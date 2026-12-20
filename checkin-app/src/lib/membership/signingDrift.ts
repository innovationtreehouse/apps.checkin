import type {
    AgreementDocument,
    AgreementSignatureSource,
    CloseReason,
    OrgMembershipProcessKind,
    OrgMembershipProcessStatus,
} from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import { householdOwesResignNow } from "@/lib/membership/householdResign";
import { jsonField } from "@/lib/membership/checkStanding";
import { fromWhere } from "@/lib/membership/lifecycle";
import { IN_FLIGHT_MS, RECONCILE_ACTOR } from "@/lib/membership/trackDrift";
import type { SigningDriftClass } from "@/lib/lifecycleDriftClasses";

/*
 * Compares each agreement and application row's signing columns with its SigningRequest,
 * by the mapping copySigningToRequests writes, and lists requests whose owner or close
 * reason the copy could not know. Read-only.
 */

const AGREEMENT_KINDS: readonly OrgMembershipProcessKind[] = ["MEMBERSHIP_RESIGN", "PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT"];
const APPLICATION_KINDS: readonly OrgMembershipProcessKind[] = ["INITIAL", "RENEWAL"];
export const LEAD_CLOSE_ACTOR = "system:person-agreement-close-on-lead";

/** A process row's own copy of its signing state. */
export type SigningCopy = {
    id: number;
    kind: OrgMembershipProcessKind;
    status: OrgMembershipProcessStatus;
    orgMembershipId: number | null;
    subjectPersonId: number | null;
    agreementVersion: number | null;
    agreementSha256: string | null;
    zohoEnvelopeId: string | null;
    zohoActionId: string | null;
    zohoClaimedAt: Date | null;
    zohoSignerPersonId: number | null;
    contractSignedAt: Date | null;
    signatureSource: AgreementSignatureSource | null;
};

export type SigningRequestRow = {
    id: number;
    document: AgreementDocument;
    orgMembershipId: number | null;
    subjectPersonId: number | null;
    agreementVersion: number | null;
    agreementSha256: string | null;
    zohoEnvelopeId: string | null;
    zohoActionId: string | null;
    zohoClaimedAt: Date | null;
    claimedById: number | null;
    contractSignedAt: Date | null;
    signedById: number | null;
    signatureSource: AgreementSignatureSource | null;
    archivedAt: Date | null;
    archivedReason: CloseReason | null;
};

/** The latest audit row that closed a process row. */
export type CloseAudit = { reason: string | null; actorSystem: string | null };

export type SigningFacts = {
    /** The row's latest close audit row; null when it has none (read for requests closed as BOARD). */
    closeAudit: CloseAudit | null;
    /** Its household owes a re-sign now and has no open re-sign row (read for closed applications with an open request). */
    resignHeld: boolean;
};

const NO_FACTS: SigningFacts = { closeAudit: null, resignHeld: false };

function sameTime(a: Date | null, b: Date | null): boolean {
    return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

function isHouseholdRow(kind: OrgMembershipProcessKind): boolean {
    return kind === "MEMBERSHIP_RESIGN" || APPLICATION_KINDS.includes(kind);
}

/** Whether the request holds what the copier writes from this row, its close and stage times aside. */
function columnsAgree(copy: SigningCopy, request: SigningRequestRow): boolean {
    const household = isHouseholdRow(copy.kind);
    const document: AgreementDocument = copy.kind === "KEY_VOLUNTEER_AGREEMENT" ? "KEY_VOLUNTEER" : "MEMBERSHIP";
    return request.document === document
        && request.orgMembershipId === (household ? copy.orgMembershipId : null)
        && request.subjectPersonId === (household ? null : copy.subjectPersonId)
        && request.agreementVersion === copy.agreementVersion
        && request.agreementSha256 === copy.agreementSha256
        && request.zohoEnvelopeId === copy.zohoEnvelopeId
        && request.zohoActionId === copy.zohoActionId
        && sameTime(request.zohoClaimedAt, copy.zohoClaimedAt)
        && request.claimedById === copy.zohoSignerPersonId
        && sameTime(request.contractSignedAt, copy.contractSignedAt)
        && request.signedById === (copy.contractSignedAt ? copy.zohoSignerPersonId : null)
        && request.signatureSource === copy.signatureSource;
}

/** An application the copy gives a request: open, or carrying any signing data. */
function applicationNeedsRequest(copy: SigningCopy): boolean {
    if (copy.status !== "ACTIVE" && copy.status !== "ARCHIVED") return true;
    return [copy.zohoEnvelopeId, copy.zohoActionId, copy.zohoSignerPersonId, copy.zohoClaimedAt, copy.contractSignedAt,
        copy.agreementVersion, copy.agreementSha256, copy.signatureSource].some((v) => v !== null);
}

/** A close the Board made with no other reason: an audit row naming no reason, not the lead close. */
function boardClose(audit: CloseAudit | null): boolean {
    return audit !== null && audit.reason === null && audit.actorSystem !== LEAD_CLOSE_ACTOR;
}

/** Every class one row and its request fall in. A request that disagrees is one line, whatever else it shows. */
export function classifySigning(copy: SigningCopy, request: SigningRequestRow | null, facts: SigningFacts = NO_FACTS): SigningDriftClass[] {
    const agreement = AGREEMENT_KINDS.includes(copy.kind);
    if (request === null) return agreement || applicationNeedsRequest(copy) ? ["signing-request-disagrees"] : [];

    const closed = copy.status === "ARCHIVED";
    const held = !agreement && closed && request.archivedAt === null && request.contractSignedAt === null && facts.resignHeld;
    const closureAgrees = held || (closed === (request.archivedAt !== null) && (request.archivedAt !== null) === (request.archivedReason !== null));
    if (!closureAgrees || !columnsAgree(copy, request)) return ["signing-request-disagrees"];

    const hits: SigningDriftClass[] = [];
    if (held) hits.push("known-request-held-for-resign");
    if (agreement && !isHouseholdRow(copy.kind) && request.subjectPersonId === null) hits.push("signing-request-ownerless");
    if (agreement && request.archivedReason === "BOARD" && !boardClose(facts.closeAudit)) hits.push("signing-close-defaulted-board");
    return hits;
}

/** Process ids and request ids an audit row touched since `since`, the sweep's own heals aside. */
export async function writtenSince(db: DbClient, since: Date): Promise<{ processes: Set<number>; requests: Set<number> }> {
    const rows = await db.auditLog.findMany({
        where: {
            tableName: { in: ["OrgMembershipProcess", "SigningRequest"] },
            timestamp: { gte: since },
            OR: [{ actorSystem: null }, { actorSystem: { not: RECONCILE_ACTOR } }],
        },
        select: { tableName: true, affectedEntityId: true },
    });
    const ids = (table: string) => new Set(rows.filter((r) => r.tableName === table).map((r) => r.affectedEntityId));
    return { processes: ids("OrgMembershipProcess"), requests: ids("SigningRequest") };
}

/** Each row's latest close audit row. */
export async function latestCloses(db: DbClient, ids: number[]): Promise<Map<number, CloseAudit>> {
    if (ids.length === 0) return new Map();
    const rows = await db.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: ids } },
        orderBy: { id: "desc" },
        select: { affectedEntityId: true, newData: true, actorSystem: true },
    });
    const closes = new Map<number, CloseAudit>();
    for (const r of rows) {
        if (closes.has(r.affectedEntityId) || jsonField(r.newData, "status") !== "ARCHIVED") continue;
        const reason = jsonField(r.newData, "reason");
        closes.set(r.affectedEntityId, { reason: typeof reason === "string" ? reason : null, actorSystem: r.actorSystem });
    }
    return closes;
}

/** Households that owe a re-sign now and have no open re-sign row. */
async function heldResignHouseholds(db: DbClient, orgMembershipIds: number[]): Promise<Set<number>> {
    const held = new Set<number>();
    for (const orgMembershipId of new Set(orgMembershipIds)) {
        const openResign = await db.orgMembershipProcess.count({ where: { orgMembershipId, kind: "MEMBERSHIP_RESIGN", ...fromWhere("PENDING_EXTERNAL_ACTION") } });
        if (openResign === 0 && await householdOwesResignNow(db, orgMembershipId)) held.add(orgMembershipId);
    }
    return held;
}

export type SigningFinding = { processId: number; status: OrgMembershipProcessStatus; cls: SigningDriftClass | "info-settle-in-flight" };

type Classified = { findings: SigningFinding[]; requestIdOf: Map<number, number | null> };

/** Every signing finding over the agreement and application rows in `processIds`, or over all of them. */
async function findSigningDrift(db: DbClient, processIds?: number[]): Promise<Classified> {
    const copies = await db.orgMembershipProcess.findMany({
        where: { kind: { in: [...AGREEMENT_KINDS, ...APPLICATION_KINDS] }, ...(processIds === undefined ? {} : { id: { in: processIds } }) },
        select: {
            id: true, kind: true, status: true, orgMembershipId: true, subjectPersonId: true, signingRequestId: true,
            agreementVersion: true, agreementSha256: true, zohoEnvelopeId: true, zohoActionId: true, zohoClaimedAt: true,
            zohoSignerPersonId: true, contractSignedAt: true, signatureSource: true,
        },
        orderBy: { id: "asc" },
    });
    const requestIdOf = new Map(copies.map((c) => [c.id, AGREEMENT_KINDS.includes(c.kind) ? c.id : c.signingRequestId]));
    const requestIds = [...requestIdOf.values()].filter((id): id is number => id !== null);
    const requests = new Map((await db.signingRequest.findMany({
        where: { id: { in: requestIds } },
        select: {
            id: true, document: true, orgMembershipId: true, subjectPersonId: true, agreementVersion: true, agreementSha256: true,
            zohoEnvelopeId: true, zohoActionId: true, zohoClaimedAt: true, claimedById: true, contractSignedAt: true, signedById: true,
            signatureSource: true, archivedAt: true, archivedReason: true,
        },
    })).map((r) => [r.id, r]));
    const requestOf = (c: (typeof copies)[number]) => { const id = requestIdOf.get(c.id) ?? null; return id === null ? null : requests.get(id) ?? null; };

    const boardClosed = copies.filter((c) => AGREEMENT_KINDS.includes(c.kind) && requestOf(c)?.archivedReason === "BOARD").map((c) => c.id);
    const closes = await latestCloses(db, boardClosed);
    const keptOpen = copies.filter((c) => APPLICATION_KINDS.includes(c.kind) && c.status === "ARCHIVED" && requestOf(c)?.archivedAt === null);
    const held = await heldResignHouseholds(db, keptOpen.flatMap((c) => (c.orgMembershipId === null ? [] : [c.orgMembershipId])));

    const findings: SigningFinding[] = copies.flatMap((c) => classifySigning(c, requestOf(c), {
        closeAudit: closes.get(c.id) ?? null,
        resignHeld: c.orgMembershipId !== null && held.has(c.orgMembershipId),
    }).map((cls) => ({ processId: c.id, status: c.status, cls })));
    return { findings, requestIdOf };
}

/**
 * Every signing finding over every agreement and application row. The rows and their
 * requests are read in separate queries, and not every signing write leaves an audit
 * row, so a finding is kept only if a second read of its row finds it again. A row an
 * audit row touched in the last `IN_FLIGHT_MS`, itself or through its request, is listed
 * as in flight instead. That audit read comes last, so a write committed during the scan
 * is caught by it. `processIds` limits the scan to those rows.
 */
export async function scanSigningDrift(db: DbClient, now: Date = new Date(), processIds?: number[]): Promise<SigningFinding[]> {
    const first = await findSigningDrift(db, processIds);
    const flagged = [...new Set(first.findings.map((f) => f.processId))];
    const again = flagged.length === 0 ? new Set<string>() : new Set((await findSigningDrift(db, flagged)).findings.map((f) => `${f.processId}|${f.cls}`));
    const findings = first.findings.filter((f) => again.has(`${f.processId}|${f.cls}`));

    const recent = await writtenSince(db, new Date(now.getTime() - IN_FLIGHT_MS));
    const inFlight = new Set(findings.map((f) => f.processId).filter((id) => {
        const requestId = first.requestIdOf.get(id) ?? null;
        return recent.processes.has(id) || (requestId !== null && recent.requests.has(requestId));
    }));
    const settled = findings.filter((f) => !inFlight.has(f.processId));
    const skipped = new Map(findings.filter((f) => inFlight.has(f.processId)).map((f) => [f.processId, f.status]));
    return [...settled, ...[...skipped].map(([processId, status]): SigningFinding => ({ processId, status, cls: "info-settle-in-flight" }))];
}
