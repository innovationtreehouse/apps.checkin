import type { OrgMembershipStatus } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import { orgToday } from "@/lib/appSettings";
import { hasAdultLead } from "@/lib/household/adultLead";
import { LEAD_AGE_SELECT, LEAD_WITH_EMAIL_REQUIRED, leavesNoLeadWithEmail } from "@/lib/household/leads";
import { applicationMergeBlock } from "./applicationBlock";
import { capitalize, leadFix, membershipMergeBlock, membershipSide, type LeadGap } from "./guard";
import { HOUSEHOLD_LEAD_WITH_OTHERS_CODE } from "./mergeRefusalCodes";
import { keeperAge, type MergeRefusal, type Side } from "./plan";

/** A merge subject and its household, as far as the lead rule goes. */
export type LeadSubject = {
    id: number;
    household: { id: number; orgMembership: { status: OrgMembershipStatus } | null; householdMembers: readonly { id: number }[] } | null;
};

/** `block`: why the merge can't go ahead. `keepGap`: what its household would lack if the kept record went instead. */
export type LeadJudgement = { block: MergeRefusal | null; keepGap: LeadGap | null };

/**
 * What the leaving record's household would lack once it is merged into `stayingId`, or null.
 * In a shared household the staying record is judged at the age the merge gives it, under either
 * choice of date of birth. Two records alone together leave nobody behind, so their age doesn't matter. A
 * staying lead's own email turns on the chosen sign-in, which the merge checks once it is chosen.
 */
async function leadGap(db: DbClient, stayingId: number, leavingId: number, householdId: number): Promise<LeadGap | null> {
    const members = await db.person.findMany({ where: { householdId }, select: { id: true, isHouseholdLead: true, ...LEAD_AGE_SELECT } });
    const leaving = members.find((m) => m.id === leavingId);
    const left = members.filter((m) => m.id !== leavingId);
    if (!leaving?.isHouseholdLead || left.length === 0) return null;
    const leads = left.filter((m) => m.isHouseholdLead);
    if (leads.length === 0) return "NO_OTHER_LEAD";
    if (left.some((m) => m.id !== stayingId)) {
        const today = await orgToday(new Date(), db);
        const adultWith = (choice: Side) => hasAdultLead(leads.map((l) => (l.id === stayingId ? keeperAge(l, leaving, choice) : l)), today);
        if (!adultWith("keep") && !adultWith("merge")) return "OTHER_LEAD_NOT_ADULT";
    }
    if (!leads.some((l) => l.id === stayingId) && await leavesNoLeadWithEmail(db, householdId, leavingId, { isLead: false })) return "OTHER_LEAD_NO_EMAIL";
    return null;
}

/**
 * Whether the merge leaves either record's household without the lead it needs,
 * whatever date of birth is chosen. Says to swap only when the swapped merge isn't refused
 * for its leads, its memberships or an open application.
 */
export async function judgeLeads(db: DbClient, keep: LeadSubject, merge: LeadSubject): Promise<LeadJudgement> {
    if (!keep.household || !merge.household) return { block: null, keepGap: null };
    const gap = await leadGap(db, keep.id, merge.id, merge.household.id);
    const keepGap = await leadGap(db, merge.id, keep.id, keep.household.id);
    if (await keptLeadTurnsYouth(db, keep, merge)) {
        return { block: { status: 400, error: keptYouthRefusal(keep.household.orgMembership?.status === "DENIED"), code: HOUSEHOLD_LEAD_WITH_OTHERS_CODE }, keepGap };
    }
    if (!gap) return { block: null, keepGap };
    if (gap === "OTHER_LEAD_NO_EMAIL") return { block: { status: 409, error: LEAD_WITH_EMAIL_REQUIRED }, keepGap };

    const denied = merge.household.orgMembership?.status === "DENIED"
        ? "Nobody can be made a lead of a denied household, so the Board must restore it on the Households page first. Then " : "";
    const fix = leadFix(gap, "that household");
    const swapWorks = !keepGap
        && !await keptLeadTurnsYouth(db, merge, keep)
        && !membershipMergeBlock({ ...membershipSide(merge), leadGap: gap }, membershipSide(keep))
        && !await applicationMergeBlock(db, merge.household.id, keep, gap);
    const error = `Cannot merge: the merged-away record leads a household with other members, and the merge would leave them with no adult lead. ${denied ? `${denied}${fix}.` : `${capitalize(fix)} first.`}${swapWorks ? " Or swap which record is kept, then merge." : ""}`;
    return { block: { status: 400, error, code: HOUSEHOLD_LEAD_WITH_OTHERS_CODE }, keepGap };
}

const LEFT_WITHOUT_ADULT_LEAD = "and the other members of its household would have no adult lead.";

const keptYouthRefusal = (denied: boolean) =>
    `Cannot merge: the merge would leave the kept record with an age under 18, ${LEFT_WITHOUT_ADULT_LEAD} Correct the age on file${denied ? "" : ", or give that household another adult lead,"} from the People page first.`;

export const CHOSEN_AGE_REFUSAL =
    `Cannot merge: with the date of birth chosen, the kept record isn't an adult, ${LEFT_WITHOUT_ADULT_LEAD} Choose the other date of birth, or first give that household another adult lead from the People page.`;

/**
 * Whether the age the merge gives the kept record costs its household the adult lead it has now,
 * under every one of `dobChoices`. The merged-away record needn't be a lead, or in that household.
 */
async function keptLeadTurnsYouth(db: DbClient, keep: LeadSubject, merge: LeadSubject, dobChoices: readonly Side[] = ["keep", "merge"]): Promise<boolean> {
    if (!keep.household) return false;
    const members = await db.person.findMany({ where: { householdId: keep.household.id }, select: { id: true, isHouseholdLead: true, ...LEAD_AGE_SELECT } });
    const leads = members.filter((m) => m.isHouseholdLead);
    if (!leads.some((l) => l.id === keep.id) || !members.some((m) => m.id !== keep.id && m.id !== merge.id)) return false;
    const today = await orgToday(new Date(), db);
    if (!hasAdultLead(leads, today)) return false;
    const mergeAge = await db.person.findUniqueOrThrow({ where: { id: merge.id }, select: LEAD_AGE_SELECT });
    const after = (choice: Side) => leads.filter((l) => l.id !== merge.id).map((l) => (l.id === keep.id ? keeperAge(l, mergeAge, choice) : l));
    return !dobChoices.some((choice) => hasAdultLead(after(choice), today));
}

/** Why the chosen date of birth would leave the kept record's household with no adult lead, or null. */
export async function chosenAgeBlock(db: DbClient, keep: LeadSubject, merge: LeadSubject, dobChoice: Side = "keep"): Promise<string | null> {
    return await keptLeadTurnsYouth(db, keep, merge, [dobChoice]) ? CHOSEN_AGE_REFUSAL : null;
}
