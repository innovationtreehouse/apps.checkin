import prisma from "@/lib/prisma";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import type { Prisma, OrgMembershipProcess } from "@/generated/prisma/client";
import { certifyPaymentPlan, yearVariantId, PaymentError } from "@/lib/membership/payment";
import { applicationStepRefusal, BLOCKED_APPLICATION, HOUSEHOLD_CHANGED, HOUSEHOLD_DENIED, openingYearChangedMessage, renewalProductMissingMessage, STAFF_HOUSEHOLD } from "@/lib/membership/grantRefusals";
import { IN_FLIGHT_INITIAL, IN_FLIGHT_RENEWAL, settledThisCycleWhere } from "@/lib/membership/lifecycle";
import type { DbClient } from "@/lib/db-client";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { isTreehouseHousehold } from "@/lib/household/treehouseAccount";
import { ensureHouseholdMembership, type HouseholdStatus } from "@/lib/membership/householdStatus";
import { householdApplicationOpenOrBlockedWhere, createRenewalProcess, liveMembershipYear } from "@/lib/membership/renewal";
import { orgToday } from "@/lib/appSettings";
import { GRANT_NEEDS_LEAD_EMAIL, hasLeadWithEmail } from "@/lib/household/leads";
import { membershipYearLabel, NO_MEMBERSHIP_YEAR_REFUSAL } from "@/lib/programYear";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";

/**
 * The Board's grant control for one membership year: it either maps a payment
 * or opens an application, never both.
 *
 * Mapping a payment certifies the household's in-flight application through the same certify path a
 * board-recorded payment takes, so the household goes ACTIVE only when that
 * application converges — paid AND background check cleared. It never writes the
 * household's status itself and never skips the check.
 *
 * - An in-flight application at PENDING_PAYMENT, joining or renewing, is certified
 *   paid for `year` (with the reason). That supersedes the family's own checkout: nothing is left payable.
 * - An in-flight application at an earlier step can't be paid yet (the family still
 *   owes details, the signature or the check consent): refused with the step.
 * - No in-flight application: one is opened for the family to complete, and the
 *   board grants once it reaches payment. An ACTIVE household that hasn't
 *   paid for the live year gets a renewal, in or out of renewal season; any other
 *   household gets an INITIAL at INTAKE. Either is for the live year, the coming one
 *   inside the renewal window; asked for any other `year`, it is refused.
 * - A BLOCKED application: refused. Only a board reset or override moves it on.
 * - DENIED: refused.
 * - A staff account's household: refused, whatever application it has.
 * - No lead of the household has an email on file: refused.
 * - No membership-year boundary set: opening is refused, since an application
 *   never opens without its year.
 * - The household is no longer in `expectedStatus`, the status the Board saw:
 *   refused and nothing changes. Each write path re-checks it under the
 *   membership row lock.
 *
 * A REVOKED household that already completed the year needs neither: the page
 * asks for `reactivateMembership` instead.
 */
export type GrantResult =
    | { paid: true; process: OrgMembershipProcess }
    | { paid: false; process: OrgMembershipProcess; opened: boolean };

/** Names the effect a grant took; only a mapped payment says "Granted". */
export function grantMessage(result: GrantResult): string {
    if (result.paid) {
        return result.process.status === "ACTIVE" ? "Granted: the membership is active." : "Granted: the membership activates once the background check clears.";
    }
    const what = result.process.kind === "RENEWAL" ? "Renewal" : "Application";
    return `${what} ${result.opened ? "opened" : "already open"}: the family completes it, then grant once it reaches payment.`;
}

/** The application a grant acts on: the household's newest one matching this. */
export const grantInFlightWhere: Prisma.OrgMembershipProcessWhereInput = {
    OR: [
        { kind: "INITIAL", status: { in: [...IN_FLIGHT_INITIAL] } },
        { kind: "RENEWAL", status: { in: [...IN_FLIGHT_RENEWAL] } },
    ],
};

function refuseDenied(): never {
    throw new PaymentError("wrong_phase", HOUSEHOLD_DENIED);
}

function refuseChanged(): never {
    throw new PaymentError("wrong_phase", HOUSEHOLD_CHANGED);
}

export async function grantMembership(
    householdId: number,
    actor: { actorId: number; reason: string },
    year: number,
    expectedStatus: HouseholdStatus,
    acknowledgeYearMismatch = false,
): Promise<GrantResult> {
    const current = await prisma.orgMembership.findUnique({ where: { householdId }, select: { status: true } });
    if (current?.status === "DENIED") refuseDenied();
    if ((current?.status ?? "NONE") !== expectedStatus) refuseChanged();
    if (await isTreehouseHousehold(prisma, householdId)) throw new PaymentError("wrong_phase", STAFF_HOUSEHOLD);
    const existing = await prisma.orgMembershipProcess.findFirst({
        where: { orgMembership: { householdId }, ...grantInFlightWhere },
        orderBy: { id: "desc" },
    });

    if (existing) {
        // COI is enforced inside certifyPaymentPlan, which also refuses any status but PENDING_PAYMENT.
        if (existing.status !== "PENDING_PAYMENT") {
            throw new PaymentError("wrong_phase", applicationStepRefusal(existing.status));
        }
        // The certify row records the reason and the granted year in its own transaction.
        await certifyPaymentPlan(existing.id, actor.actorId, { reason: actor.reason, year, acknowledgeYearMismatch, grant: true, expectedHouseholdStatus: expectedStatus });
        return { paid: true, process: await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: existing.id } }) };
    }
    // certifyPaymentPlan checks the lead email after the Board check; this covers opening an application.
    if (!(await hasLeadWithEmail(prisma, householdId))) throw new PaymentError("wrong_phase", GRANT_NEEDS_LEAD_EMAIL);
    const liveYear = await openingYear();
    if (year !== liveYear) throw new PaymentError("wrong_phase", openingYearChangedMessage(membershipYearLabel(liveYear)));
    const membership = await ensureHouseholdMembership(prisma, householdId);

    // createRenewalProcess opens only while the locked row is still ACTIVE.
    if (expectedStatus === "ACTIVE") return openRenewal(membership.id, liveYear);

    const opened = await openInitial(membership.id, householdId, actor, liveYear, expectedStatus);
    if (opened === "changed") refuseChanged();
    if (opened === "blocked") {
        throw new PaymentError("wrong_phase", BLOCKED_APPLICATION);
    }
    return { paid: false, ...opened };
}

/** The live year on the org's today, which an application the grant opens is for. Refused with no boundary set. */
async function openingYear(): Promise<number> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const liveYear = liveMembershipYear(settings?.orgMembershipYearBoundary, await orgToday());
    if (liveYear === null) throw new PaymentError("wrong_phase", NO_MEMBERSHIP_YEAR_REFUSAL);
    return liveYear;
}

export type RenewalBar = { reason: "settled" } | { reason: "no_product"; yearLabel: string };

/**
 * The live membership year (null with no boundary set) and why a renewal for it
 * can't open for this household: already paid for it, or no store product to pay
 * through. Out of renewal season the live year is the one in progress, so an
 * unpaid household is lapsed; in season it is the coming year.
 */
export async function liveYearRenewalBar(orgMembershipId: number): Promise<{ liveYear: number | null; bar: RenewalBar | null }> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const liveYear = liveMembershipYear(settings?.orgMembershipYearBoundary, await orgToday());
    const settled = await prisma.orgMembershipProcess.findFirst({ where: { orgMembershipId, ...settledThisCycleWhere(liveYear) }, select: { id: true } });
    if (settled) return { liveYear, bar: { reason: "settled" } };
    if (liveYear !== null && !(await yearVariantId(liveYear))) {
        return { liveYear, bar: { reason: "no_product", yearLabel: membershipYearLabel(liveYear) } };
    }
    return { liveYear, bar: null };
}

/**
 * A lapsed ACTIVE household renews for the live year; one already paid for it has nothing to pay.
 * The renewal pays for that year, so it opens only while the year has a store product.
 */
async function openRenewal(orgMembershipId: number, liveYear: number): Promise<GrantResult> {
    const { bar } = await liveYearRenewalBar(orgMembershipId);
    if (bar?.reason === "settled") throw new PaymentError("wrong_phase", "This household has already paid for the current membership year.");
    if (bar?.reason === "no_product") throw new PaymentError("wrong_phase", renewalProductMissingMessage(bar.yearLabel));
    const process = await createRenewalProcess(orgMembershipId, liveYear);
    if (!process) refuseChanged();
    return { paid: false, process, opened: true };
}

/**
 * Open an INITIAL application at INTAKE, serialized on the membership row like
 * startIntake. The status and BLOCKED checks sit under that row lock, so a deny,
 * an activation, a revoke or a block that lands after the caller's pre-check
 * still stops the open.
 */
async function openInitial(
    orgMembershipId: number,
    householdId: number,
    actor: { actorId: number; reason: string },
    membershipYear: number,
    expectedStatus: HouseholdStatus,
): Promise<{ process: OrgMembershipProcess; opened: boolean } | "changed" | "blocked"> {
    const findInFlight = (db: DbClient) =>
        db.orgMembershipProcess.findFirst({ where: { orgMembershipId, kind: "INITIAL", status: { in: [...IN_FLIGHT_INITIAL] } }, orderBy: { id: "desc" } });
    try {
        return await prisma.$transaction(async (tx) => {
            const [locked] = await tx.$queryRaw<{ status: HouseholdStatus }[]>`SELECT status FROM "OrgMembership" WHERE id = ${orgMembershipId} FOR UPDATE`;
            if (locked?.status !== expectedStatus) return "changed" as const;
            await lockLiveHouseholds(tx, [householdId]);
            const open = await tx.orgMembershipProcess.findMany({
                where: { orgMembershipId, ...householdApplicationOpenOrBlockedWhere },
                orderBy: { id: "desc" },
            });
            if (open.some((p) => p.status === "BLOCKED")) return "blocked" as const;
            if (open[0]) return { process: open[0], opened: false };
            const process = await tx.orgMembershipProcess.create({ data: { orgMembershipId, kind: "INITIAL", status: "INTAKE", membershipYear } });
            await copySigningToRequests(tx, [process.id]);
            await refreshCheckGates(tx, [householdId]);
            await tx.auditLog.create({
                data: {
                    actorId: actor.actorId,
                    action: "CREATE",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: process.id,
                    secondaryAffectedEntity: householdId,
                    newData: { orgMembershipId, kind: "INITIAL", status: "INTAKE", membershipYear, openedByGrant: true, reason: actor.reason },
                },
            });
            return { process, opened: true };
        });
    } catch (e) {
        // membership_one_inflight_initial: a concurrent start won; return its row.
        if (isPrismaError(e, "P2002")) {
            const winner = await findInFlight(prisma);
            if (winner) return { process: winner, opened: false };
        }
        throw e;
    }
}
