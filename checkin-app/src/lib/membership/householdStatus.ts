/**
 * OrgMembership.status — the household's status machine, declared once: its
 * events, the transition table derived from them, and the ∅→NONE create
 * `ensureHouseholdMembership`. The engine's `apply` is the one runtime writer of
 * the column; the sealed client refuses a status write anywhere else.
 *
 * Rules (owner, 2026-10-12):
 *   - an application converging (paid + check cleared) makes a household ACTIVE;
 *   - the board reactivates a REVOKED household for a year it already completed that way;
 *   - ACTIVE stops only by REVOKED or DENIED; nothing returns ACTIVE/REVOKED to NONE;
 *   - DENIED never becomes ACTIVE; its only exit is the board's restore to NONE;
 *   - activity that reaches a DENIED household changes nothing and goes to the board
 *     (`raiseDeniedHouseholdActivity`); a board grant is only refused;
 *   - entering DENIED revokes trusted-adult access and lists program ties for the
 *     board (`applyHouseholdDenial`); entering REVOKED does neither.
 *
 * Client-safe apart from the lazily-imported raise and denial: Prisma is `import type` only,
 * and the writers take the client as a parameter.
 */
import type { OrgMembershipStatus } from "@/generated/prisma/client";
import { recordAudit, type AuditActor } from "@/lib/auditActor";
import { withTx, type DbClient, type TxClient } from "@/lib/db-client";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import type { Expect, Equal } from "@/lib/lifecycle";
import { defineMachine, transitionsOf, type Applied } from "@/lib/lifecycle/machine";

export type HouseholdStatus = "NONE" | "ACTIVE" | "REVOKED" | "DENIED";

/** Type-only enum parity: fails to compile if the schema enum drifts from the union. */
export type _StatusParity = Expect<Equal<HouseholdStatus, OrgMembershipStatus>>;

/** The household machine. Each event's source states are the ones its command accepts. */
export const HOUSEHOLD = defineMachine({
    model: "OrgMembership",
    states: ["NONE", "ACTIVE", "REVOKED", "DENIED"],
    create: { to: "NONE", actor: "applicant/board/system" },
    events: {
        /** A paid application's check clears; an ACTIVE household's renewal stays ACTIVE. */
        converge: { from: ["NONE", "REVOKED", "ACTIVE"], to: "ACTIVE", actor: "system" },
        /** The board undoes a revoke in a year the household already paid and cleared for. */
        reactivate: { from: ["REVOKED"], to: "ACTIVE", actor: "board" },
        revoke: { from: ["ACTIVE"], to: "REVOKED", actor: "board" },
        deny: { from: ["NONE", "ACTIVE", "REVOKED"], to: "DENIED", actor: "board" },
        /** Undeny: DENIED's one exit. */
        restore: { from: ["DENIED"], to: "NONE", actor: "board" },
    },
    secondary: "householdId",
    onEnter: {
        // Lazy, so this definition stays importable from pages and the generator CLI.
        DENIED: async (tx, row, actor) => {
            const { applyHouseholdDenial } = await import("@/lib/membership/denial");
            await applyHouseholdDenial(tx, row.householdId, actor);
        },
    },
});

export const STATES: readonly HouseholdStatus[] = HOUSEHOLD.states;

export const isHouseholdStatus = (value: unknown): value is HouseholdStatus => STATES.some((s) => s === value);

export const TRANSITIONS = transitionsOf(HOUSEHOLD);

export const INITIAL_STATES: readonly HouseholdStatus[] = ["NONE"];

/**
 * ∅→NONE: the household's membership row, created at NONE if missing. Never changes an
 * existing row. Refuses an archived household, locking the membership row before the
 * household row, the order archiving takes them in.
 */
export async function ensureHouseholdMembership(client: DbClient, householdId: number): Promise<{ id: number; status: HouseholdStatus }> {
    return withTx(client, async (db) => {
        await db.$queryRaw`SELECT id FROM "OrgMembership" WHERE "householdId" = ${householdId} FOR UPDATE`;
        await lockLiveHouseholds(db, [householdId]);
        const { orgToday } = await import("@/lib/appSettings");
        const memberSince = await orgToday(new Date(), db);
        // ON CONFLICT DO NOTHING waits out a concurrent insert without raising: a unique
        // violation would abort a caller's transaction, leaving it unable to read the winner.
        await db.orgMembership.createMany({ data: { householdId, memberSince }, skipDuplicates: true });
        return db.orgMembership.findUniqueOrThrow({ where: { householdId }, select: { id: true, status: true } });
    });
}

/**
 * After a `converge`: on a household's first activation, memberSince becomes the org's day
 * the joining application was started, the date the household recognizes. A household that
 * was active before keeps its date: a renewal, a REVOKED household returning, and a denied
 * member restored to NONE, whose earlier application stays ACTIVE.
 */
export async function stampMemberSinceOnJoin(
    tx: TxClient,
    orgMembershipId: number,
    converged: Applied<HouseholdStatus>,
    application: { id: number; createdAt: Date },
    actor: AuditActor,
): Promise<void> {
    if (!converged.applied || converged.from !== "NONE") return;
    const wasActive = await tx.orgMembershipProcess.findFirst({
        where: { orgMembershipId, id: { not: application.id }, status: "ACTIVE" },
        select: { id: true },
    });
    if (wasActive) return;
    const { orgToday } = await import("@/lib/appSettings");
    const memberSince = await orgToday(application.createdAt, tx);
    const { memberSince: old } = await tx.orgMembership.findUniqueOrThrow({ where: { id: orgMembershipId }, select: { memberSince: true } });
    if (old.getTime() === memberSince.getTime()) return;
    await tx.orgMembership.update({ where: { id: orgMembershipId }, data: { memberSince } });
    await recordAudit(tx, actor, {
        action: "EDIT",
        tableName: "OrgMembership",
        affectedEntityId: orgMembershipId,
        oldData: { memberSince: old },
        newData: { memberSince, reason: `joining application #${application.id} activated` },
    });
}

/**
 * Locks the OrgMembership rows of `householdIds` FOR UPDATE, in household-id order,
 * and returns the first DENIED household among them, or null. A household move or
 * merge holds these locks so a concurrent deny either lands first and is seen, or
 * waits for the move. Callers that also take board roles (`lockBoardRoles`) take
 * them first, the order a deny takes its locks in.
 */
export async function lockAndFindDeniedHousehold(tx: TxClient, householdIds: readonly number[]): Promise<number | null> {
    let denied: number | null = null;
    for (const householdId of [...new Set(householdIds)].sort((a, b) => a - b)) {
        const [row] = await tx.$queryRaw<{ status: HouseholdStatus }[]>`SELECT status FROM "OrgMembership" WHERE "householdId" = ${householdId} FOR UPDATE`;
        if (row?.status === "DENIED" && denied === null) denied = householdId;
    }
    return denied;
}

/**
 * Something happened to a DENIED household after the deny (a payment, an approval,
 * an application start). Nothing changes; the board gets a CRITICAL payment
 * exception (queue + email). Call after the transaction commits: it writes through
 * the root client.
 */
export async function raiseDeniedHouseholdActivity(ref: {
    householdId: number;
    processId?: number | null;
    personId?: number | null;
    /** The Shopify order that carried the money, so the row dedupes and stays resolved per order. */
    shopifyOrderId?: string | null;
    what: string;
}): Promise<void> {
    // Lazy so the table above stays importable without the DB client (generator CLI, pages).
    const [{ raisePaymentException }, { logger }, { default: prisma }] = await Promise.all([
        import("@/lib/finance/reconcile/exceptions"),
        import("@/lib/logger"),
        import("@/lib/prisma"),
    ]);
    logger.warn(`[membership] activity on DENIED household ${ref.householdId}: ${ref.what}`);
    // An exception row with neither a process nor a person would dedupe against every
    // other household's; anchor it on a household member instead.
    const personId = ref.processId || ref.personId
        ? ref.personId ?? null
        : (await prisma.person.findFirst({
              where: { householdId: ref.householdId },
              orderBy: [{ isHouseholdLead: "desc" }, { id: "asc" }],
              select: { id: true },
          }))?.id ?? null;
    await raisePaymentException("DENIED_HOUSEHOLD_ACTIVITY", {
        shopifyOrderId: ref.shopifyOrderId ?? null,
        processId: ref.processId ?? null,
        personId,
        severity: "CRITICAL",
        reason: `The household is denied, and this reached it: ${ref.what}.`,
    });
}
