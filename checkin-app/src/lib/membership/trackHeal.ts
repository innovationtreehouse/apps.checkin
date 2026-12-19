import type { CloseReason, OrgMembershipProcessKind, Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import { logger } from "@/lib/logger";
import { recordAudit, systemActor } from "@/lib/auditActor";
import { lockOrgMembershipRows, lockPersonRows, lockProcessRows } from "@/lib/lockOrder";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import { jsonField } from "@/lib/membership/checkStanding";
import { AFTER_SUBMIT, BEFORE_SUBMIT, RECONCILE_ACTOR, scanTrackDrift, type TrackFinding } from "@/lib/membership/trackDrift";
import { REVERSAL_KINDS, orderReversalRecordedAt, recordReversal } from "@/lib/finance/reconcile/exceptions";
import { TRACK_DRIFT_CLASSES, type TrackDriftClass } from "@/lib/lifecycleDriftClasses";

/*
 * Heals the track columns the drift report finds out of step, before the report's own
 * scan, so the scan lists what is left. Each column is set the way the expand release's
 * backfill set it. The Board's classes (a legacy step, an agreement signed with no time,
 * the owner rule, a status no track explains) are left for the Board.
 */

const ACTOR = systemActor(RECONCILE_ACTOR);

type TrackColumn = "submittedAt" | "refundOwedAt" | "blockedAt" | "archivedAt" | "archivedReason" | "activatedAt" | "paymentReversedAt";

/** The track column each healed class sets, filled where it is missing and cleared where the report expects none. */
const COLUMN_OF = {
    "track-submitted-at": "submittedAt",
    "track-refund-owed-at": "refundOwedAt",
    "track-blocked-at": "blockedAt",
    "track-archived-at": "archivedAt",
    "track-archived-reason": "archivedReason",
    "track-activated-at": "activatedAt",
    "track-payment-reversed-at": "paymentReversedAt",
} satisfies Partial<Record<TrackDriftClass, TrackColumn>>;

type ColumnClass = keyof typeof COLUMN_OF;

/** A heal that only fills: an activation time is never taken away here. */
const FILL_ONLY: ReadonlySet<TrackDriftClass> = new Set(["track-activated-at"]);

const isColumnClass = (cls: TrackDriftClass): cls is ColumnClass => Object.hasOwn(COLUMN_OF, cls);

const isHealable = (cls: TrackDriftClass) => isColumnClass(cls) || cls === "track-check-gate" || cls === "reversal-not-in-ledger";

/** A row the report lists without counting: only its missing columns are filled. */
const isListed = (cls: TrackDriftClass) => {
    const { tier } = TRACK_DRIFT_CLASSES[cls];
    return tier === "accepted" || tier === "known" || tier === "info";
};

export type TrackHealSummary = {
    /** Rows healed, by the class each heal fixed. */
    healed: Partial<Record<TrackDriftClass, number>>;
    /** The findings of each owner whose heal threw: left as they were, for Problems. */
    failed: TrackFinding[];
};

type Unit = { orgMembershipId: number | null; personId: number | null; findings: TrackFinding[] };

type HealRow = {
    id: number;
    kind: OrgMembershipProcessKind;
    orgMembershipId: number | null;
    shopifyOrderId: string | null;
    stageEnteredAt: Date | null;
    createdAt: Date;
} & Record<TrackColumn, Date | CloseReason | null>;

type AuditRow = { affectedEntityId: number; timestamp: Date; oldData: Prisma.JsonValue; newData: Prisma.JsonValue };

/** What one owner's heal wrote, by row: the old and new value of each column, and the classes healed. */
type Changes = Map<number, { old: Record<string, Prisma.InputJsonValue | null>; new: Record<string, Prisma.InputJsonValue | null>; classes: TrackDriftClass[] }>;

/**
 * Heals every healable finding, one owner per transaction: a household's applications
 * together, a person's rows together, any other row alone. One that throws is logged
 * and returned in `failed`; the rest carry on.
 */
export async function healTrackDrift(now: Date = new Date()): Promise<TrackHealSummary> {
    const { findings } = await scanTrackDrift(prisma, now);
    const flagged = findings.filter((f) => isHealable(f.cls));
    const summary: TrackHealSummary = { healed: {}, failed: [] };
    if (flagged.length === 0) return summary;

    const owners = await prisma.orgMembershipProcess.findMany({
        where: { id: { in: [...new Set(flagged.map((f) => f.processId))] } },
        select: { id: true, orgMembershipId: true, subjectPersonId: true },
    });
    const units = new Map<string, Unit>();
    for (const owner of owners) {
        const key = owner.orgMembershipId !== null ? `m${owner.orgMembershipId}` : owner.subjectPersonId !== null ? `p${owner.subjectPersonId}` : `r${owner.id}`;
        const unit = units.get(key) ?? { orgMembershipId: owner.orgMembershipId, personId: owner.orgMembershipId === null ? owner.subjectPersonId : null, findings: [] };
        unit.findings.push(...flagged.filter((f) => f.processId === owner.id));
        units.set(key, unit);
    }

    const count = (cls: TrackDriftClass) => {
        summary.healed[cls] = (summary.healed[cls] ?? 0) + 1;
    };
    for (const unit of units.values()) {
        try {
            await healUnit(unit, now, count);
        } catch (error) {
            logger.error(`[lifecycle-reconcile] track heal failed for processes ${unit.findings.map((f) => f.processId).join(", ")}:`, error);
            summary.failed.push(...unit.findings);
        }
    }
    return summary;
}

/** Heals one owner's rows, counting each heal once it has committed. */
async function healUnit(unit: Unit, now: Date, count: (cls: TrackDriftClass) => void): Promise<void> {
    for (const f of unit.findings.filter((x) => x.cls === "reversal-not-in-ledger")) {
        for (let marked = await recordMissingReversal(f.processId); marked > 0; marked--) count(f.cls);
    }
    const ids = [...new Set(unit.findings.map((f) => f.processId))];
    const written = await prisma.$transaction(async (tx) => {
        let where: Prisma.OrgMembershipProcessWhereInput = { id: { in: ids } };
        if (unit.orgMembershipId !== null) {
            where = { orgMembershipId: unit.orgMembershipId };
            await lockOrgMembershipRows(tx, [unit.orgMembershipId]);
        } else if (unit.personId !== null) {
            where = { subjectPersonId: unit.personId, orgMembershipId: null };
            await lockPersonRows(tx, [unit.personId]);
        }
        const rows = await tx.orgMembershipProcess.findMany({ where, select: { id: true } });
        await lockProcessRows(tx, rows.map((r) => r.id));

        // Re-read under the locks: only what the report still finds is healed.
        const { findings } = await scanTrackDrift(tx, now, where);
        const changes: Changes = new Map();
        await healGate(tx, unit.orgMembershipId, findings, changes);
        await healColumns(tx, findings, changes, now);
        for (const [id, change] of changes) {
            await recordAudit(tx, ACTOR, {
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: id,
                oldData: change.old,
                newData: { ...change.new, healed: change.classes },
            });
        }
        return [...changes.values()].flatMap((c) => c.classes);
    });
    written.forEach(count);
}

/**
 * Records the ledger row of the order a paid application stands on when the order still
 * has an unresolved reversal problem and no ledger row, and returns how many applications
 * it marked. Runs outside the owner's
 * transaction: `recordReversal` takes its own locks, memberships first.
 */
async function recordMissingReversal(processId: number): Promise<number> {
    const row = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId }, select: { shopifyOrderId: true, paidAt: true } });
    const order = row.shopifyOrderId;
    if (order === null || row.paidAt === null) return 0;
    if (await prisma.orderReversal.findUnique({ where: { shopifyOrderId: order }, select: { shopifyOrderId: true } })) return 0;
    const problem = await prisma.paymentException.findFirst({
        where: { shopifyOrderId: order, kind: { in: REVERSAL_KINDS }, status: { not: "RESOLVED" } },
        orderBy: { id: "asc" },
        select: { kind: true },
    });
    const kind = REVERSAL_KINDS.find((k) => k === problem?.kind);
    if (!kind) return 0;
    return (await recordReversal(order, kind, ACTOR)).length;
}

/**
 * Refreshes the household's gates through their writer when the report finds one out of
 * step. Left alone while a row of the household is in flight, or when the row out of
 * step is one the report lists without counting.
 */
async function healGate(tx: TxClient, orgMembershipId: number | null, findings: TrackFinding[], changes: Changes): Promise<void> {
    const stale = findings.filter((f) => f.cls === "track-check-gate");
    if (orgMembershipId === null || stale.length === 0) return;
    if (findings.some((f) => f.cls === "info-settle-in-flight")) return;
    const listed = new Set(findings.filter((f) => isListed(f.cls)).map((f) => f.processId));
    if (stale.some((f) => listed.has(f.processId))) return;

    const membership = await tx.orgMembership.findUniqueOrThrow({ where: { id: orgMembershipId }, select: { householdId: true } });
    const gates = () => tx.orgMembershipProcess.findMany({ where: { orgMembershipId }, select: { id: true, checkGate: true } });
    const before = new Map((await gates()).map((r) => [r.id, r.checkGate]));
    await refreshCheckGates(tx, [membership.householdId]);
    for (const { id, checkGate } of await gates()) {
        const was = before.get(id);
        if (was === undefined || was === checkGate) continue;
        if (listed.has(id)) throw new Error(`The gate refresh moved process ${id}, which the report lists without counting.`);
        note(changes, id, "checkGate", was, checkGate, "track-check-gate");
    }
}

/** Fills or clears each track column the report finds out of step, by the backfill's rule. */
async function healColumns(tx: TxClient, findings: TrackFinding[], changes: Changes, now: Date): Promise<void> {
    const listed = new Set(findings.filter((f) => isListed(f.cls)).map((f) => f.processId));
    const due = findings.filter((f): f is TrackFinding & { cls: ColumnClass } => isColumnClass(f.cls));
    if (due.length === 0) return;

    const rows: HealRow[] = await tx.orgMembershipProcess.findMany({
        where: { id: { in: [...new Set(due.map((f) => f.processId))] } },
        select: {
            id: true, kind: true, orgMembershipId: true, shopifyOrderId: true, stageEnteredAt: true, createdAt: true,
            submittedAt: true, refundOwedAt: true, blockedAt: true, archivedAt: true, archivedReason: true, activatedAt: true, paymentReversedAt: true,
        },
    });
    const audits: AuditRow[] = await tx.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: rows.map((r) => r.id) } },
        orderBy: { id: "asc" },
        select: { affectedEntityId: true, timestamp: true, oldData: true, newData: true },
    });
    const rules = new BackfillRules(tx, audits, now);

    for (const f of due) {
        const row = rows.find((r) => r.id === f.processId);
        if (!row) continue;
        const column = COLUMN_OF[f.cls];
        const current = row[column];
        let next: Date | CloseReason | null = null;
        if (current === null) next = await rules.value(f.cls, row);
        else if (listed.has(row.id) || FILL_ONLY.has(f.cls)) continue;
        if (next === current) continue;
        await tx.orgMembershipProcess.update({ where: { id: row.id }, data: columnData(column, next) });
        note(changes, row.id, column, current, next, f.cls);
    }
}

type TrackData = Partial<Record<Exclude<TrackColumn, "archivedReason">, Date | null>> & { archivedReason?: CloseReason | null };

function columnData(column: TrackColumn, value: Date | CloseReason | null): TrackData {
    const at = value instanceof Date ? value : null;
    switch (column) {
        case "submittedAt": return { submittedAt: at };
        case "refundOwedAt": return { refundOwedAt: at };
        case "blockedAt": return { blockedAt: at };
        case "archivedAt": return { archivedAt: at };
        case "activatedAt": return { activatedAt: at };
        case "paymentReversedAt": return { paymentReversedAt: at };
        case "archivedReason": return { archivedReason: value instanceof Date ? null : value };
    }
}

function note(changes: Changes, id: number, column: string, was: Date | string | null, to: Date | string | null, cls: TrackDriftClass) {
    const change = changes.get(id) ?? { old: {}, new: {}, classes: [] };
    change.old[column] = was instanceof Date ? was.toISOString() : was;
    change.new[column] = to instanceof Date ? to.toISOString() : to;
    change.classes.push(cls);
    changes.set(id, change);
}

/** The expand release's backfill rules for one column's value, over one owner's audit rows. */
class BackfillRules {
    private readonly denials = new Map<number, Promise<Date | null>>();

    constructor(private readonly tx: TxClient, private readonly audits: AuditRow[], private readonly now: Date) {}

    private of(id: number) {
        return this.audits.filter((a) => a.affectedEntityId === id);
    }

    /** The latest audit row moving the row into `status` from another step. */
    private entered(id: number, status: string): AuditRow | undefined {
        return this.of(id).filter((a) => jsonField(a.newData, "status") === status && jsonField(a.oldData, "status") !== status).at(-1);
    }

    /** The latest audit row writing `status`. */
    private latest(id: number, status: string): AuditRow | undefined {
        return this.of(id).filter((a) => jsonField(a.newData, "status") === status).at(-1);
    }

    async value(cls: ColumnClass, row: HealRow): Promise<Date | CloseReason | null> {
        switch (cls) {
            case "track-submitted-at": {
                const left = this.of(row.id).find((a) => BEFORE_SUBMIT.some((s) => s === jsonField(a.oldData, "status")) && AFTER_SUBMIT.some((s) => s === jsonField(a.newData, "status")));
                return left?.timestamp ?? row.createdAt;
            }
            case "track-refund-owed-at":
                return (row.orgMembershipId === null ? null : await this.deniedAt(row.orgMembershipId)) ?? this.now;
            case "track-blocked-at":
                return row.stageEnteredAt ?? this.entered(row.id, "BLOCKED")?.timestamp ?? row.createdAt;
            case "track-archived-at":
                return row.stageEnteredAt ?? row.createdAt;
            case "track-archived-reason":
                return closeReason(row.kind, this.latest(row.id, "ARCHIVED")?.newData ?? null);
            case "track-activated-at":
                return this.entered(row.id, "ACTIVE")?.timestamp ?? row.stageEnteredAt ?? row.createdAt;
            case "track-payment-reversed-at":
                return orderReversalRecordedAt(this.tx, row.shopifyOrderId);
        }
    }

    /** When the household's membership was last denied, from its audit rows; read once per membership. */
    private deniedAt(orgMembershipId: number): Promise<Date | null> {
        const known = this.denials.get(orgMembershipId);
        if (known) return known;
        const read = this.tx.auditLog
            .findMany({
                where: { tableName: "OrgMembership", affectedEntityId: orgMembershipId },
                orderBy: { id: "desc" },
                select: { timestamp: true, newData: true },
            })
            .then((rows) => rows.find((r) => jsonField(r.newData, "status") === "DENIED")?.timestamp ?? null);
        this.denials.set(orgMembershipId, read);
        return read;
    }
}

const DENIAL_REASONS = ["household denied", "closed unjudged: household denied"];

/** Why a household application or check review closed, from its close's audit row. */
function closeReason(kind: OrgMembershipProcessKind, close: Prisma.JsonValue | null): CloseReason {
    const reason = jsonField(close, "reason");
    if (DENIAL_REASONS.some((r) => r === reason) || jsonField(close, "closeReason") === "household denied") return "DENIAL";
    if (kind !== "PERSON_BG") return "BOARD";
    if (jsonField(close, "action") === "closed: opened for the wrong person") return "WRONG_PERSON";
    if (reason === "duplicate PERSON_BG resolved by participant merge") return "MERGE";
    return "REVIEW_CLOSED";
}
