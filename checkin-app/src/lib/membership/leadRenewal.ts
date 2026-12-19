import prisma from "@/lib/prisma";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import type { OrgMembershipProcess } from "@/generated/prisma/client";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { personActor } from "@/lib/auditActor";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import { closeEarlierRenewals, householdApplicationOpenOrBlockedWhere, RenewalError } from "@/lib/membership/renewal";
import { liveYearRenewalBar, type RenewalBar } from "@/lib/membership/grant";
import { isMembershipLapsed } from "@/lib/membership/lapsed";
import { membershipValidThrough } from "@/lib/orgMembership";
import { orgToday } from "@/lib/appSettings";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";

export type RenewalOffer = {
    /** A lead may open the renewal now. */
    openable: boolean;
    /** Why a lapsed household's renewal can't open yet: its live year has no store product. */
    notOpenNotice: string | null;
};

/** What the Membership page offers an ACTIVE household with no open application. */
export async function renewalOffer(orgMembershipId: number, householdId: number): Promise<RenewalOffer> {
    const { liveYear, bar } = await liveYearRenewalBar(orgMembershipId);
    if (bar?.reason === "no_product" && isMembershipLapsed(await membershipValidThrough(householdId), await orgToday())) {
        return { openable: false, notOpenNotice: noProductNotice(bar.yearLabel) };
    }
    return { openable: liveYear !== null && bar === null, notOpenNotice: null };
}

function noProductNotice(yearLabel: string): string {
    return `Renewal for ${yearLabel} isn't open yet. Please contact the board.`;
}

function barRefusal(liveYear: number | null, bar: RenewalBar | null): RenewalError | null {
    if (liveYear === null) return new RenewalError("wrong_phase", "Renewal isn't open yet. Please contact the board.");
    if (bar?.reason === "settled") return new RenewalError("wrong_phase", "Your household has already paid for this membership year.");
    if (bar?.reason === "no_product") return new RenewalError("wrong_phase", noProductNotice(bar.yearLabel));
    return null;
}

type OpenOutcome = { process: OrgMembershipProcess } | "denied" | "inactive" | "blocked" | "open";

/**
 * A household lead opens their own household's renewal for the live membership year:
 * the year a lapsed household is missing, or the coming year in renewal season. It
 * opens on the same terms as the Board's per-household control (not already paid
 * for that year, and the year has a store product), and only for an ACTIVE, live
 * household with no open or blocked application. The renewal then waits at
 * PENDING_RENEWAL for the lead to confirm, like one the Board opened.
 */
export async function openRenewalForUser(userId: number): Promise<OrgMembershipProcess> {
    const user = await prisma.person.findUnique({ where: { id: userId }, select: { householdId: true, isHouseholdLead: true } });
    if (!user?.householdId) throw new RenewalError("not_found", "You are not in a household.");
    if (!user.isHouseholdLead) throw new RenewalError("not_lead", "Only a household lead can renew the membership.");
    const householdId = user.householdId;

    const membership = await prisma.orgMembership.findUnique({ where: { householdId }, select: { id: true, status: true } });
    if (!membership) throw inactiveRefusal();
    const { liveYear, bar } = await liveYearRenewalBar(membership.id);
    if (membership.status === "ACTIVE") {
        const refusal = barRefusal(liveYear, bar);
        if (refusal) throw refusal;
    }
    if (liveYear === null) throw inactiveRefusal();

    const outcome = await openUnderLock(membership.id, householdId, userId, liveYear);
    if (typeof outcome === "object") return outcome.process;
    switch (outcome) {
        case "denied":
            await raiseDeniedHouseholdActivity({ householdId, personId: userId, what: "openRenewalForUser refused" });
            throw new RenewalError("denied", "Your household can't renew. Please contact the board.");
        case "inactive":
            throw inactiveRefusal();
        case "blocked":
            throw new RenewalError("blocked", "Your household's application is with the board. Please contact the board.");
        case "open":
            throw new RenewalError("wrong_phase", "Your household already has an application open. Continue it instead.");
    }
}

function inactiveRefusal(): RenewalError {
    return new RenewalError("wrong_phase", "Your household isn't an active Treehouse Member, so there is no membership to renew.");
}

/**
 * The status, archive and open-application checks sit under the Membership row lock,
 * then the Household lock, so a concurrent deny, archive, Board open or double-click
 * either commits first and is seen here or waits for this open. A renewal for an
 * earlier year is closed first. The renewal is for `membershipYear`.
 */
async function openUnderLock(orgMembershipId: number, householdId: number, userId: number, membershipYear: number): Promise<OpenOutcome> {
    try {
        return await prisma.$transaction(async (tx): Promise<OpenOutcome> => {
            const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM "OrgMembership" WHERE id = ${orgMembershipId} FOR UPDATE`;
            if (locked?.status === "DENIED") return "denied";
            if (locked?.status !== "ACTIVE") return "inactive";
            await lockLiveHouseholds(tx, [householdId]);
            if (!(await closeEarlierRenewals(tx, orgMembershipId, membershipYear))) return "open";
            const open = await tx.orgMembershipProcess.findMany({
                where: { orgMembershipId, ...householdApplicationOpenOrBlockedWhere },
                select: { status: true },
            });
            if (open.some((p) => p.status === "BLOCKED")) return "blocked";
            if (open.length > 0) return "open";
            const process = await tx.orgMembershipProcess.create({ data: { orgMembershipId, kind: "RENEWAL", status: "PENDING_RENEWAL", membershipYear } });
            await copySigningToRequests(tx, [process.id]);
            await refreshCheckGates(tx, [householdId]);
            await tx.auditLog.create({
                data: {
                    ...personActor(userId),
                    action: "CREATE",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: process.id,
                    secondaryAffectedEntity: householdId,
                    newData: { orgMembershipId, kind: "RENEWAL", status: "PENDING_RENEWAL", membershipYear, openedByLead: true },
                },
            });
            return { process };
        });
    } catch (e) {
        // membership_one_inflight_renewal: a concurrent open won.
        if (isPrismaError(e, "P2002")) return "open";
        throw e;
    }
}
