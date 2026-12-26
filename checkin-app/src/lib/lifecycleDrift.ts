/**
 * Invariant-driven lifecycle drift — the scan + reconcile that is the payoff for
 * the membership machine's `validate()` oracle. Enrollment needs no scan: the
 * database's CHECK constraints refuse every off-diagram place.
 *
 * `scanLifecycleViolations` runs the machine's OWN `validate` over every
 * application, adds the application-track, signing and payment findings, and returns them —
 * read-only, shared by the System Status surface and the reconciler cron.
 * `runLifecycleReconcile` first heals the application-track
 * columns (`healTrackDrift`), the signing requests (`healSigningDrift`) and the
 * payment and plan-request rows (`healPaymentDrift`), then records
 * the findings the Problems list carries (`onProblems`), which it shows as alerts
 * (`driftProblemItems`).
 *
 * This module NEVER re-derives an invariant: it calls the machine's `validate`,
 * so picture, panel, and reconciler cannot disagree with the guards.
 */
import { ServiceError, type StuckItem } from "@checkin/component-kit";
import prisma from "@/lib/prisma";
import { validate as validateMembership } from "@/lib/membership/lifecycle";
import { scanTrackDrift } from "@/lib/membership/trackDrift";
import { healTrackDrift } from "@/lib/membership/trackHeal";
import { scanSigningDrift } from "@/lib/membership/signingDrift";
import { healSigningDrift } from "@/lib/membership/signingHeal";
import { scanPaymentDrift } from "@/lib/membership/paymentDrift";
import { healPaymentDrift } from "@/lib/membership/paymentHeal";
import {
    DRIFT_CLASSES, driftClass, onProblems, type DriftTier, type PaymentDriftClass, type SigningDriftClass, type TrackDriftClass,
} from "@/lib/lifecycleDriftClasses";

/** The Problems list's name for recorded off-diagram rows. */
export const DRIFT_LIBRARY = "lifecycle";
const DRIFT_HREF = "/system-status/lifecycle";

export type LifecycleModel = "OrgMembershipProcess" | "MembershipPayment" | "PaymentPlanRequest";

/** One finding: which model, a human key, the status, the broken invariant or class, and how it counts. */
export type LifecycleViolation = {
    model: LifecycleModel;
    /** Human-readable row key, e.g. `process 12`. */
    key: string;
    status: string;
    /** The invariant name `validate` returned (e.g. "active-is-bg-cleared"), or the drift class. */
    invariant: string;
    tier: DriftTier;
    /** A plain-words name for the finding. */
    title: string;
    /** The applications the finding is about. */
    processIds: number[];
};

/**
 * Scan every application with the machine's own `validate()`, add the track, signing
 * and payment findings, and return them all.
 * Read-only. Nullable timestamps are collapsed to presence booleans — the shape
 * `validate` expects (never a `Date | null`).
 */
export async function scanLifecycleViolations(): Promise<{
    violations: LifecycleViolation[];
    scanned: number;
}> {
    const violations: LifecycleViolation[] = [];

    // Every kind is scanned; `kind` goes to `validate` because the machine's invariants
    // are kind-specific, and deciding which rows to skip HERE would re-derive them.
    const processes = await prisma.orgMembershipProcess.findMany({
        select: {
            id: true,
            status: true,
            kind: true,
            contractSignedAt: true,
            bgConsentAt: true,
            bgClearedAt: true,
            paidAt: true,
        },
    });
    for (const p of processes) {
        const bad = validateMembership({
            status: p.status,
            kind: p.kind,
            contractSignedAt: p.contractSignedAt !== null,
            bgConsentAt: p.bgConsentAt !== null,
            bgClearedAt: p.bgClearedAt !== null,
            paidAt: p.paidAt !== null,
        });
        if (bad) {
            violations.push({
                model: "OrgMembershipProcess",
                key: `process ${p.id}`,
                status: p.status,
                invariant: bad.invariant,
                tier: "invariant",
                title: bad.invariant,
                processIds: [p.id],
            });
        }
    }

    const { findings } = await scanTrackDrift(prisma);
    for (const f of findings) {
        const { tier, title } = DRIFT_CLASSES[f.cls];
        violations.push({ model: "OrgMembershipProcess", key: `process ${f.processId}`, status: f.status, invariant: f.cls, tier, title, processIds: [f.processId] });
    }
    const listed = [
        ...(await scanSigningDrift(prisma)).map((f) => ({ model: "OrgMembershipProcess" as const, key: `process ${f.processId}`, status: f.status, cls: f.cls, processIds: [f.processId] })),
        ...await scanPaymentDrift(prisma),
    ];
    for (const f of listed) {
        const { tier, title } = DRIFT_CLASSES[f.cls];
        violations.push({ model: f.model, key: f.key, status: f.status, invariant: f.cls, tier, title, processIds: f.processIds });
    }

    // A row skipped as in flight by more than one scan is listed once.
    const unique = [...new Map(violations.map((v) => [driftIdentity(v), v])).values()];
    return { violations: unique, scanned: processes.length };
}

/** Summary returned by the reconciler cron. */
export type ReconcileSummary = {
    scanned: number;
    /** Findings the Problems list carries, healed ones included. */
    violations: number;
    /** Findings the next status release waits on. */
    gateItems: number;
    /** Accepted, known and information-only findings: listed on System Status, never counted. */
    listed: number;
    healed: number;
    /** Application rows whose track columns were healed, by the class each heal fixed. */
    trackHealed: Partial<Record<TrackDriftClass, number>>;
    /** Agreement and application rows whose signing request was healed, by the class each heal fixed. */
    signingHealed: Partial<Record<SigningDriftClass, number>>;
    /** Applications whose payment or plan-request rows were healed, by the class each heal fixed. */
    paymentHealed: Partial<Record<PaymentDriftClass, number>>;
    /** Refunded payment rows recorded for refunds and leftover orders no row recorded. */
    refundRowsRecorded: number;
    /** Off-diagram rows not recorded by an earlier run. */
    newViolations: number;
    /** Heals that threw. Read by `withCron`. */
    failed: number;
};

type DriftIdentity = Pick<LifecycleViolation, "key" | "invariant"> & { model: string };

const driftIdentity = (row: DriftIdentity) => `${row.model}|${row.key}|${row.invariant}`;

/**
 * Sync LifecycleDriftReport with the off-diagram set and return how many rows are new.
 * A row that leaves the set loses its record, so its return gets a new `firstReportedAt`
 * and is listed on Problems again, whatever was dismissed before.
 */
async function recordDrift(violations: LifecycleViolation[]): Promise<number> {
    const known = await prisma.lifecycleDriftReport.findMany({ select: { id: true, model: true, key: true, invariant: true } });
    const knownIdentities = new Set(known.map(driftIdentity));
    const currentIdentities = new Set(violations.map(driftIdentity));

    const left = known.filter((r) => !currentIdentities.has(driftIdentity(r))).map((r) => r.id);
    if (left.length > 0) await prisma.lifecycleDriftReport.deleteMany({ where: { id: { in: left } } });

    const fresh = violations.filter((v) => !knownIdentities.has(driftIdentity(v)));
    if (fresh.length > 0) {
        await prisma.lifecycleDriftReport.createMany({
            data: fresh.map(({ model, key, invariant }) => ({ model, key, invariant })),
            skipDuplicates: true,
        });
    }
    return fresh.length;
}

/** The Problems line for one recorded finding. */
function driftDetail(r: { model: string; key: string; invariant: string }): string {
    const cls = driftClass(r.invariant);
    if (cls) return `Lifecycle drift: ${r.model} ${r.key}: ${cls.title}. ${cls.action} The line clears after the next nightly run once the record agrees, or Dismiss to acknowledge it until then`;
    return `Lifecycle drift: ${r.model} ${r.key} breaks invariant ${r.invariant}. Fix the record and the line clears after the next nightly run, or Dismiss to acknowledge it until the next nightly run`;
}

type DriftProblemItem = StuckItem & { detail: string; alert: true };

/** Each recorded off-diagram row as a Problems alert raised when first reported; Dismiss acknowledges it until the next nightly run. */
export async function driftProblemItems(): Promise<DriftProblemItem[]> {
    const rows = await prisma.lifecycleDriftReport.findMany({
        select: { model: true, key: true, invariant: true, firstReportedAt: true },
        orderBy: { firstReportedAt: "asc" },
    });
    return rows.map((r): DriftProblemItem => ({
        id: r.key,
        step: r.invariant,
        href: DRIFT_HREF,
        failedAt: r.firstReportedAt,
        alert: true,
        detail: driftDetail(r),
    }));
}

/** An off-diagram row has nothing to retry: fixing the record or Dismiss is the fix. */
export async function retryDrift(): Promise<void> {
    throw new ServiceError(409, "Lifecycle drift has nothing to retry; fix the record or dismiss it");
}

/** Who dismissed an off-diagram row from the Problems list, when, and the note they left. */
export type DriftAcknowledgement = { by: string; at: Date; note: string | null };

/**
 * Each violation with its acknowledgement: the dismissal of its recorded row at that row's `firstReportedAt` made since
 * the latest daily check, as the Problems list counts it (`acknowledgedSince`), or null.
 */
export async function withAcknowledgements(
    violations: LifecycleViolation[],
): Promise<(LifecycleViolation & { acknowledgement: DriftAcknowledgement | null })[]> {
    const reports = violations.length === 0 ? [] : await prisma.lifecycleDriftReport.findMany({
        where: { OR: violations.map(({ model, key, invariant }) => ({ model, key, invariant })) },
        select: { model: true, key: true, invariant: true, firstReportedAt: true },
    });
    const dismissals = reports.length === 0 ? [] : await prisma.problemDismissal.findMany({
        where: { library: DRIFT_LIBRARY, OR: reports.map((r) => ({ step: r.invariant, itemId: r.key, failedAt: r.firstReportedAt })) },
        select: { step: true, itemId: true, failedAt: true, dismissedById: true, dismissedAt: true, note: true },
    });
    const since = dismissals.length === 0 ? null : await (await import("@/lib/problems")).acknowledgedSince(new Date());
    const standing = dismissals.filter((d) => since !== null && d.dismissedAt > since);
    const people = standing.length === 0 ? [] : await prisma.person.findMany({
        where: { id: { in: [...new Set(standing.map((d) => d.dismissedById))] } },
        select: { id: true, name: true },
    });
    const nameOf = new Map(people.map((p) => [p.id, p.name?.trim() || `Person #${p.id}`]));
    const reportedAt = new Map(reports.map((r) => [driftIdentity(r), r.firstReportedAt.getTime()]));

    return violations.map((v) => {
        const at = reportedAt.get(driftIdentity(v));
        const d = standing.find((x) => x.step === v.invariant && x.itemId === v.key && x.failedAt.getTime() === at);
        return {
            ...v,
            acknowledgement: d ? { by: nameOf.get(d.dismissedById) ?? `Person #${d.dismissedById}`, at: d.dismissedAt, note: d.note } : null,
        };
    });
}

/** An application a finding is about, with the name of the household it belongs to. */
export type DriftApplication = { id: number; household: string | null };

/**
 * Each violation with its applications named by household, in place of its bare process ids:
 * the subject's household for a person's check, else the membership's, else the one a review was requested for.
 */
export async function withApplications<V extends LifecycleViolation>(
    violations: V[],
): Promise<(Omit<V, "processIds"> & { applications: DriftApplication[] })[]> {
    const ids = [...new Set(violations.flatMap((v) => v.processIds))];
    const processes = ids.length === 0 ? [] : await prisma.orgMembershipProcess.findMany({
        where: { id: { in: ids } },
        select: {
            id: true,
            subjectPerson: { select: { household: { select: { name: true } } } },
            orgMembership: { select: { household: { select: { name: true } } } },
            requestedForHousehold: { select: { name: true } },
        },
    });
    const householdOf = new Map(processes.map((p): [number, string | null] => {
        const household = p.subjectPerson ? p.subjectPerson.household : p.orgMembership?.household ?? p.requestedForHousehold;
        return [p.id, household?.name.trim() || null];
    }));
    return violations.map(({ processIds, ...v }) => ({
        ...v,
        applications: processIds.map((id) => ({ id, household: householdOf.get(id) ?? null })),
    }));
}

/**
 * The reconciler sweep: heal the application-track columns, the
 * signing requests and the payment rows, record every remaining finding the Problems list carries, return a summary. Complementary
 * to the order-driven `lib/finance/reconcile/` — this one is invariant-driven.
 */
export async function runLifecycleReconcile(): Promise<ReconcileSummary> {
    // Heal first, so the post-heal scan doesn't re-report a row we just fixed.
    const track = await healTrackDrift();
    const signing = await healSigningDrift();
    const payment = await healPaymentDrift();
    const healed = total(track.healed) + total(signing.healed) + total(payment.healed) + payment.refundRows;
    const failedLines = [
        ...failedHealLines("track-heal-failed", track.failed),
        ...failedHealLines("signing-heal-failed", signing.failed),
        ...failedHealLines("payment-heal-failed", payment.failed),
    ];

    const { violations: all, scanned } = await scanLifecycleViolations();
    const violations = [...all.filter((v) => onProblems(v.tier)), ...failedLines];
    const newViolations = await recordDrift(violations);

    return {
        scanned,
        violations: healed + violations.length,
        gateItems: violations.filter((v) => v.tier === "gate").length,
        listed: all.length - all.filter((v) => onProblems(v.tier)).length,
        healed,
        trackHealed: track.healed,
        signingHealed: signing.healed,
        paymentHealed: payment.healed,
        refundRowsRecorded: payment.refundRows,
        newViolations,
        failed: failedLines.length,
    };
}

const total = (healed: Partial<Record<string, number>>) => Object.values(healed).reduce((sum: number, n) => sum + (n ?? 0), 0);

type FailedHeal = "track-heal-failed" | "signing-heal-failed" | "payment-heal-failed";

/** A Problems line for each row whose heal threw. */
function failedHealLines(cls: FailedHeal, findings: { processId: number; status: string }[]): LifecycleViolation[] {
    const { tier, title } = DRIFT_CLASSES[cls];
    const rows = new Map(findings.map((f) => [f.processId, f.status]));
    return [...rows].map(([processId, status]) => ({ model: "OrgMembershipProcess", key: `process ${processId}`, status, invariant: cls, tier, title, processIds: [processId] }));
}
