import { logger } from "@/lib/logger";
import { leadMembersWhere } from "@/lib/household/leads";
import prisma from "@/lib/prisma";
import { handler, unauthorized } from "@/security/handler";
import { ordersByLegacyIds, type MirrorOrder } from "@/lib/shopifyRead/client";
import { archivedPeople, personNamesById } from "@/lib/person/archivedPeople";
import { diagnose, type Diagnosis } from "@/lib/finance/reconcile/diagnose";
import { ownHouseholdCheck, PROBLEM_PROCESS_SELECT, type ProblemRecords } from "@/lib/finance/ownHouseholdProblem";
import { orderPanels, type OrderPanel } from "@/lib/finance/reconcile/orderPanel";

/**
 * GET /api/finance-ops/payments — the reconciler-detected payment problems
 * (PaymentException) still needing action, which the board acts on and finance
 * reads: OPEN or ACKNOWLEDGED, CRITICAL before WARN, newest first.
 *
 * Live order amounts are NOT stored on the row (they drift): we re-read them from
 * the s-read mirror by shopifyOrderId, with the order's name and its panel (lines,
 * checkout attributes, related orders). A row stored without a reason gets one worked
 * out now. A mirror-less env (unconfigured) just yields no live block or panel — the
 * row still lists. See lib/shopifyRead/client.ts.
 *
 * `ownHousehold` says whether the PATCH route's own-household rule bars the viewer from
 * acting on the row, or null when that isn't known.
 */
export const GET = handler(
    "GET /api/finance-ops/payments",
    async ({ auth }) => {
        if (auth.type !== "session") throw unauthorized();

        const exceptions = await prisma.paymentException.findMany({
            where: { status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
            orderBy: [{ severity: 'desc' }, { detectedAt: 'desc' }], // CRITICAL(1) before WARN(0), newest first
        });

        // Batch the display-context lookups: households (via process), people, and
        // programs — one query each, keyed back onto the rows below.
        const processIds = [...new Set(exceptions.map((e) => e.processId).filter((v): v is number => v !== null))];
        const personIds = [...new Set(exceptions.map((e) => e.personId).filter((v): v is number => v !== null))];
        const programIds = [...new Set(exceptions.map((e) => e.programId).filter((v): v is number => v !== null))];
        // Only an ACKNOWLEDGED row is claimed; a claim left on any other row is not shown.
        const claimerOf = (e: (typeof exceptions)[number]) => (e.status === 'ACKNOWLEDGED' ? e.claimedById : null);
        const claimerIds = [...new Set(exceptions.map(claimerOf).filter((v): v is number => v !== null))];
        const orderIds = [...new Set(exceptions.map((e) => e.shopifyOrderId).filter((v): v is string => v !== null))];

        const [processes, persons, programs, readOrders, claimerNames] = await Promise.all([
            processIds.length
                ? prisma.orgMembershipProcess.findMany({
                      where: { id: { in: processIds } },
                      select: {
                          ...PROBLEM_PROCESS_SELECT,
                          id: true,
                          orgMembership: {
                              select: {
                                  ...PROBLEM_PROCESS_SELECT.orgMembership.select,
                                  household: {
                                      select: {
                                          name: true,
                                          // The household lead carries the contact email shown in the queue.
                                          householdMembers: {
                                              where: leadMembersWhere(),
                                              select: { name: true, email: true },
                                              take: 1,
                                          },
                                      },
                                  },
                              },
                          },
                      },
                  })
                : Promise.resolve([]),
            personIds.length
                ? prisma.person.findMany({ where: { id: { in: personIds } }, select: { id: true, name: true, email: true } })
                : Promise.resolve([]),
            programIds.length
                ? prisma.program.findMany({ where: { id: { in: programIds } }, select: { id: true, name: true } })
                : Promise.resolve([]),
            // Mirror read is best-effort: an unconfigured env returns [], and a
            // transient mirror error (null) must not take the whole queue down.
            hydrateOrders(orderIds),
            personNamesById(prisma, claimerIds),
        ]);

        const orders = readOrders ?? [];
        const procMap = new Map(processes.map((p) => [p.id, p]));
        // A merged-away payer keeps their name; the address to chase falls to the household lead.
        const personMap = new Map<number, { name: string | null; email?: string | null }>(persons.map((p) => [p.id, p]));
        for (const archived of await archivedPeople(prisma, personIds.filter((id) => !personMap.has(id)))) {
            personMap.set(archived.id, { name: archived.name });
        }
        const programMap = new Map(programs.map((p) => [p.id, p]));
        const orderMap = new Map(orders.filter((o) => o.legacyId !== null).map((o) => [o.legacyId as string, o]));
        const problems = exceptions.map((e): ProblemRecords => ({
            personId: e.personId,
            process: e.processId !== null ? procMap.get(e.processId) ?? null : null,
            order: e.shopifyOrderId === null ? null : readOrders === null ? "unreadable" : orderMap.get(e.shopifyOrderId) ?? null,
        }));
        const [panels, ownHousehold, diagnoses] = await Promise.all([
            buildPanels(orders),
            ownHouseholdFlags(auth.user.id, problems),
            Promise.all(exceptions.map((e) => (e.reason !== null ? null : diagnoseRow(e, e.shopifyOrderId !== null ? orderMap.get(e.shopifyOrderId) ?? null : null)))),
        ]);

        const rows = exceptions.map((e, i) => {
            const proc = e.processId !== null ? procMap.get(e.processId) : undefined;
            const household = proc?.orgMembership?.household;
            const lead = household?.householdMembers[0];
            const person = e.personId !== null ? personMap.get(e.personId) : undefined;
            const program = e.programId !== null ? programMap.get(e.programId) : undefined;
            const order = e.shopifyOrderId !== null ? orderMap.get(e.shopifyOrderId) : undefined;
            const claimerId = claimerOf(e);

            return {
                id: e.id,
                kind: e.kind,
                severity: e.severity,
                status: e.status,
                shopifyOrderId: e.shopifyOrderId,
                processId: e.processId,
                programId: e.programId,
                personId: e.personId,
                detectedAt: e.detectedAt,
                claimedByName: claimerId !== null ? claimerNames.get(claimerId) ?? null : null,
                claimedAt: claimerId !== null ? e.claimedAt : null,
                familyName: person?.name ?? household?.name ?? null,
                familyEmail: person?.email ?? lead?.email ?? null,
                programName: program?.name ?? null,
                orderName: order?.name ?? null,
                reason: e.reason ?? diagnoses[i]?.reason ?? null,
                reasonAsOfNow: e.reason === null && !!diagnoses[i]?.asOfNow,
                order: e.shopifyOrderId !== null ? panels.get(e.shopifyOrderId) ?? null : null,
                live: order
                    ? {
                          financialStatus: order.financialStatus,
                          totalCents: order.totalCents,
                          totalRefundedCents: order.totalRefundedCents,
                          cancelledAt: order.cancelledAt,
                      }
                    : null,
                ownHousehold: ownHousehold[i],
            };
        });

        return { PaymentQueueRow: rows };
    }
);

/** Best-effort order panels; never throws (mirror down → no panels). */
async function buildPanels(orders: MirrorOrder[]): Promise<Map<string, OrderPanel>> {
    try {
        return await orderPanels(orders);
    } catch (error) {
        logger.error("Failed to build payment-exception order panels:", error);
        return new Map();
    }
}

/** Best-effort reason for a row stored without one; never throws. */
async function diagnoseRow(e: Parameters<typeof diagnose>[0], order: MirrorOrder | null): Promise<Diagnosis | null> {
    try {
        return await diagnose(e, order);
    } catch (error) {
        logger.error("Failed to work out a payment exception's reason:", error);
        return null;
    }
}

/** Each problem's `ownHousehold` for the viewer; null, with the failure logged, for one that can't be checked. */
async function ownHouseholdFlags(viewerId: number, problems: ProblemRecords[]): Promise<(boolean | null)[]> {
    const check = await ownHouseholdCheck(viewerId, problems);
    return Promise.all(problems.map(async (problem) => {
        try {
            return (await check(problem)).ownHousehold;
        } catch (error) {
            logger.error("Failed to check a payment exception against the viewer's household:", error);
            return null;
        }
    }));
}

/** Best-effort live-amount lookup; never throws (mirror unconfigured → [], read failed → null). */
async function hydrateOrders(orderIds: string[]): Promise<MirrorOrder[] | null> {
    if (orderIds.length === 0) return [];
    try {
        return await ordersByLegacyIds(orderIds);
    } catch (error) {
        logger.error("Failed to hydrate payment-exception order amounts:", error);
        return null;
    }
}
