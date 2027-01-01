import prisma from "@/lib/prisma";
import type { OrgMembershipProcess, Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import { personActor } from "@/lib/auditActor";
import { isOrderReversed } from "@/lib/finance/reconcile/exceptions";
import { recordUnreportedReversalOnProcess } from "@/lib/finance/reconcile/liveOrder";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { GRANT_NEEDS_LEAD_EMAIL, hasLeadWithEmail } from "@/lib/household/leads";
import { isTreehouseHousehold } from "@/lib/household/treehouseAccount";
import { apply } from "@/lib/lifecycle/machine";
import { lockProcessRows } from "@/lib/lockOrder";
import { householdCheckStandings, householdQualifies } from "@/lib/membership/checkRejections";
import { checkValidFor, jsonField } from "@/lib/membership/checkStanding";
import { grantInFlightWhere } from "@/lib/membership/grant";
import { applicationStepRefusal, BLOCKED_APPLICATION, HOUSEHOLD_CHANGED, HOUSEHOLD_DENIED, notReactivatableMessage, STAFF_HOUSEHOLD } from "@/lib/membership/grantRefusals";
import { HOUSEHOLD, type HouseholdStatus } from "@/lib/membership/householdStatus";
import { PaymentError } from "@/lib/membership/payment";
import { householdApplicationOpenOrBlockedWhere } from "@/lib/membership/renewal";
import { membershipYearLabel } from "@/lib/programYear";

/** Applications that reached membership on a payment still held, for one of `years`. */
const completedWhere = (years: number[]): Prisma.OrgMembershipProcessWhereInput => ({
    kind: { in: ["INITIAL", "RENEWAL"] },
    status: "ACTIVE",
    paidAt: { not: null },
    paymentReversedAt: null,
    appliesToYear: { in: years },
});

/**
 * Whether the household still stands completed for `year`: an application that became
 * a membership, its payment not refunded, cancelled or disputed, and the household
 * qualifying today on its background checks, judged for that year as an activation does.
 */
async function standsCompleted(db: DbClient, membership: { id: number; householdId: number }, year: number): Promise<boolean> {
    const completed = await db.orgMembershipProcess.findMany({
        where: { orgMembershipId: membership.id, ...completedWhere([year]) },
        select: { shopifyOrderId: true },
    });
    let paid = false;
    for (const { shopifyOrderId } of completed) {
        if (!shopifyOrderId || !(await isOrderReversed(db, shopifyOrderId))) paid = true;
    }
    return paid && householdQualifies(await householdCheckStandings(db, membership.householdId, await checkValidFor(year, db)));
}

/**
 * Whether an open application stops a reactivation for `year`: one for that same year, or a
 * joining application not at payment, since joining is for a household that is not a member.
 * A renewal for another year never does; it stays open for the family.
 */
const stopsReactivation = (p: Pick<OrgMembershipProcess, "kind" | "status" | "membershipYear">, year: number) =>
    p.membershipYear === year || (p.kind !== "RENEWAL" && p.status !== "PENDING_PAYMENT");

/**
 * The year each REVOKED household can be reactivated for, keyed by membership id: the
 * earliest of `years` it stands completed for with no open application in the way. A
 * household with none is absent.
 */
export async function reactivationYears(memberships: { id: number; householdId: number }[], years: number[]): Promise<Map<number, number>> {
    const found = new Map<number, number>();
    if (memberships.length === 0 || years.length === 0) return found;
    const candidates = await prisma.orgMembershipProcess.findMany({
        where: { orgMembershipId: { in: memberships.map((m) => m.id) }, ...completedWhere(years) },
        select: { orgMembershipId: true, appliesToYear: true },
        orderBy: { appliesToYear: "asc" },
    });
    const open = await prisma.orgMembershipProcess.findMany({
        where: { orgMembershipId: { in: candidates.flatMap((p) => p.orgMembershipId ?? []) }, ...grantInFlightWhere },
        select: { orgMembershipId: true, kind: true, status: true, membershipYear: true },
    });
    const byId = new Map(memberships.map((m) => [m.id, m]));
    // ponytail: a few queries per candidate; only households revoked in a year they paid for reach here.
    for (const { orgMembershipId, appliesToYear } of candidates) {
        const membership = orgMembershipId === null ? undefined : byId.get(orgMembershipId);
        if (!membership || appliesToYear === null || found.has(membership.id)) continue;
        if (open.some((p) => p.orgMembershipId === membership.id && stopsReactivation(p, appliesToYear))) continue;
        if (await standsCompleted(prisma, membership, appliesToYear)) found.set(membership.id, appliesToYear);
    }
    return found;
}

export type LastRevoke = { at: Date; by: string | null; reason: string | null };

/** Each membership's latest revoke, from its audit row, keyed by membership id: what the Board reads before undoing it. */
export async function lastRevokes(membershipIds: number[]): Promise<Map<number, LastRevoke>> {
    if (membershipIds.length === 0) return new Map();
    const rows = await prisma.auditLog.findMany({
        where: { tableName: "OrgMembership", affectedEntityId: { in: membershipIds }, newData: { path: ["status"], equals: "REVOKED" } },
        orderBy: { id: "asc" },
        select: { affectedEntityId: true, actorId: true, timestamp: true, newData: true },
    });
    const latest = new Map(rows.map((r) => [r.affectedEntityId, r]));
    const actors = await prisma.person.findMany({ where: { id: { in: [...latest.values()].map((r) => r.actorId) } }, select: { id: true, name: true } });
    const names = new Map(actors.map((a) => [a.id, a.name]));
    return new Map([...latest].map(([id, r]) => {
        const reason = jsonField(r.newData, "reason");
        return [id, { at: r.timestamp, by: names.get(r.actorId) ?? null, reason: typeof reason === "string" ? reason : null }];
    }));
}

/**
 * The Board's grant for a REVOKED household that already completed `year`: ACTIVE again
 * at once, with no application and no payment. Everything is judged under the membership
 * row lock, so of two Board members the second is told the household changed.
 *
 * Refused, changing nothing: a caller who is not on the Board; a staff account's household; a DENIED household; one no
 * longer REVOKED; one with no lead who has an email; a year not paid, refunded, or whose
 * check no longer stands; a BLOCKED application; and an open application that
 * `stopsReactivation`. Any other open application is left as it is.
 */
export async function reactivateMembership(householdId: number, actor: { actorId: number; reason: string }, year: number): Promise<void> {
    const person = await prisma.person.findUnique({ where: { id: actor.actorId }, select: { isBoardMember: true } });
    if (!person?.isBoardMember) throw new PaymentError("forbidden", "Only a Board member can reactivate a membership.");
    if (await isTreehouseHousehold(prisma, householdId)) throw new PaymentError("wrong_phase", STAFF_HOUSEHOLD);

    // Before the transaction, since it waits on the store.
    const completed = await prisma.orgMembershipProcess.findMany({ where: { orgMembership: { householdId }, ...completedWhere([year]) }, select: { id: true } });
    for (const { id } of completed) await recordUnreportedReversalOnProcess(id);

    await prisma.$transaction(async (tx) => {
        const [membership] = await tx.$queryRaw<{ id: number; status: HouseholdStatus }[]>`SELECT id, status FROM "OrgMembership" WHERE "householdId" = ${householdId} FOR UPDATE`;
        if (membership?.status === "DENIED") throw new PaymentError("wrong_phase", HOUSEHOLD_DENIED);
        if (membership?.status !== "REVOKED") throw new PaymentError("wrong_phase", HOUSEHOLD_CHANGED);
        await lockLiveHouseholds(tx, [householdId]);
        if (!(await hasLeadWithEmail(tx, householdId))) throw new PaymentError("wrong_phase", GRANT_NEEDS_LEAD_EMAIL);
        await lockProcessRows(tx, completed.map((p) => p.id));

        const open = await tx.orgMembershipProcess.findMany({
            where: { orgMembershipId: membership.id, ...householdApplicationOpenOrBlockedWhere },
            select: { kind: true, status: true, membershipYear: true },
        });
        if (open.some((p) => p.status === "BLOCKED")) throw new PaymentError("wrong_phase", BLOCKED_APPLICATION);
        const stopping = open.find((p) => stopsReactivation(p, year));
        // A payable application for this same year is granted, which pays it.
        if (stopping) throw new PaymentError("wrong_phase", stopping.status === "PENDING_PAYMENT" ? HOUSEHOLD_CHANGED : applicationStepRefusal(stopping.status));

        if (!(await standsCompleted(tx, { id: membership.id, householdId }, year))) {
            throw new PaymentError("wrong_phase", notReactivatableMessage(membershipYearLabel(year)));
        }
        const { applied } = await apply(tx, HOUSEHOLD, { id: membership.id }, "reactivate", {
            actor: personActor(actor.actorId),
            reason: actor.reason,
            audit: { reactivatedYear: year },
        });
        if (!applied) throw new PaymentError("wrong_phase", HOUSEHOLD_CHANGED);
    });
}
