import { attesterRefusal, attestOutcome, rejectionState, reviewStep, volunteerTick } from "@/lib/membership/rules/checkReview";

type Decision = Parameters<typeof attestOutcome>[2][number];
const decision = (reviewerId: number, householdId: number | null, result: Decision["result"] = "APPROVE"): Decision => ({ reviewerId, result, reviewer: { householdId } });

const ME = 1;

describe("rejectionState", () => {
    const of = (...results: Decision["result"][]) => rejectionState(results.map((result) => ({ result })));

    it.each([
        ["no decision", of(), null],
        ["approvals alone", of("APPROVE", "APPROVE"), null],
        ["one rejection", of("REJECT"), "waiting"],
        ["an approval then a rejection", of("APPROVE", "REJECT"), "split"],
        ["a rejection then an approval", of("REJECT", "APPROVE"), "split"],
        ["two rejections", of("REJECT", "REJECT"), "decided"],
    ])("%s", (_label, state, expected) => {
        expect(state).toBe(expected);
    });
});

describe("reviewStep", () => {
    const waiting = { kind: "PERSON_BG" as const, status: "PENDING_BG_REVIEW" as const, subjectPersonId: 5 as number | null, bgConsentAt: new Date(0), bgClearedAt: null, attestations: [] as Decision[] };
    const blockedByMe = { ...waiting, status: "BLOCKED" as const, attestations: [decision(ME, 10, "REJECT")] };
    const notWaiting = { step: "refuse", code: "wrong_phase", message: "This background check is not awaiting review." };
    const blockedByOther = { ...blockedByMe, attestations: [decision(2, 20, "REJECT")] };
    const waitsForReset = { ...notWaiting, message: "This background check waits for the Board to reset it." };
    const split = { ...notWaiting, message: "Reviewers disagree about this background check. It waits for the Board to reset it." };
    const decided = { ...notWaiting, message: "Two reviewers have rejected this background check. Only the Board can reset it." };
    const notReviewed = { step: "refuse", code: "wrong_phase", message: "This application is decided by its people's check reviews, not reviewed itself." };

    it.each([
        ["decides a waiting review", waiting, "APPROVE" as const, { step: "decide" }],
        ["decides a rejection of a waiting review", waiting, "REJECT" as const, { step: "decide" }],
        ["leaves a repeat decision on a waiting review to the attester's refusal", { ...waiting, attestations: [decision(ME, 10)] }, "APPROVE" as const, { step: "decide" }],
        ["switches the reviewer's own rejection to approve", blockedByMe, "APPROVE" as const, { step: "switch" }],
        ["leaves a second rejection by the rejector to the attester's refusal", blockedByMe, "REJECT" as const, { step: "decide" }],
        ["decides an approval after another reviewer's rejection", blockedByOther, "APPROVE" as const, { step: "decide" }],
        ["decides a rejection after another reviewer's rejection", blockedByOther, "REJECT" as const, { step: "decide" }],
        ["refuses a review that names nobody and carries a rejection", { ...blockedByOther, subjectPersonId: null }, "REJECT" as const, waitsForReset],
        ["refuses a blocked review with no decision", { ...blockedByMe, attestations: [] }, "APPROVE" as const, waitsForReset],
        ["refuses a third reviewer on a split review", { ...blockedByMe, attestations: [decision(2, 20), decision(3, 30, "REJECT")] }, "APPROVE" as const, split],
        ["refuses a split review's approver", { ...blockedByMe, attestations: [decision(ME, 10), decision(2, 20, "REJECT")] }, "APPROVE" as const, split],
        ["switches the rejection on a split review", { ...blockedByMe, attestations: [decision(ME, 10, "REJECT"), decision(2, 20)] }, "APPROVE" as const, { step: "switch" }],
        ["refuses a third reviewer after two rejections", { ...blockedByMe, attestations: [decision(2, 20, "REJECT"), decision(3, 30, "REJECT")] }, "APPROVE" as const, decided],
        ["refuses a rejector changing to approve after two rejections", { ...blockedByMe, attestations: [decision(ME, 10, "REJECT"), decision(2, 20, "REJECT")] }, "APPROVE" as const, decided],
        ["refuses a review whose check has not started", { ...waiting, bgConsentAt: null }, "APPROVE" as const, notWaiting],
        ["refuses a cleared review", { ...waiting, bgClearedAt: new Date(0) }, "APPROVE" as const, notWaiting],
        ["refuses a closed review", { ...waiting, status: "ARCHIVED" as const }, "APPROVE" as const, notWaiting],
        ["refuses a household application", { ...waiting, kind: "INITIAL" as const }, "APPROVE" as const, notReviewed],
        ["refuses a household application before its own rejection is switched", { ...blockedByMe, kind: "INITIAL" as const }, "APPROVE" as const, notReviewed],
    ])("%s", (_label, review, result, expected) => {
        expect(reviewStep(review, ME, result)).toEqual(expected);
    });
});

describe("attesterRefusal", () => {
    const already = { code: "already_attested", message: "You have already reviewed this background check." };
    const moved = { code: "wrong_phase", message: "Your household changed while you were reviewing. Reload and try again." };
    const shared = { code: "same_household_reviewer", message: "Another reviewer from your household has already reviewed this background check." };
    const at = (householdId: number | null, lockedHouseholdId = householdId) => ({ id: ME, householdId, lockedHouseholdId });

    it.each([
        ["allows the first reviewer", at(10), [], null],
        ["allows a reviewer from another household", at(10), [decision(2, 20)], null],
        ["never counts two missing households as shared", at(null), [decision(2, null)], null],
        ["refuses a reviewer who already decided", at(10), [decision(ME, 20)], already],
        ["refuses a reviewer who changed household", at(20, 10), [], moved],
        ["refuses a reviewer who left their household", at(null, 10), [], moved],
        ["refuses a reviewer who joined a household", at(10, null), [], moved],
        ["refuses a household-mate of an earlier reviewer", at(10), [decision(2, 20), decision(3, 10)], shared],
        ["gives already decided before a changed household and a shared one", at(20, 10), [decision(ME, 20), decision(2, 20)], already],
        ["gives already decided before a shared household", at(10), [decision(2, 10), decision(ME, 10)], already],
        ["gives a changed household before a shared new one", at(20, 10), [decision(2, 20)], moved],
        ["gives a changed household before a shared old one", at(20, 10), [decision(2, 10)], moved],
    ])("%s", (_label, reviewer, attestations, expected) => {
        expect(attesterRefusal(reviewer, attestations)).toEqual(expected);
    });
});

describe("attestOutcome", () => {
    const person = { id: 5, householdId: 50 };
    const dependent = {
        outcome: "refuse",
        code: "same_household_reviewer",
        message: "An earlier approver is now in this person's household, so this review cannot clear. Ask the board to reset it.",
    };

    const dependentRejector = {
        ...dependent,
        message: "The reviewer who rejected this is now in this person's household, so a second rejection cannot decide it. Ask the board to reset it.",
    };

    it.each([
        ["waits after a first approval", "APPROVE" as const, person, [], { outcome: "wait", approvals: 1 }],
        ["clears on a second approval", "APPROVE" as const, person, [decision(2, 20)], { outcome: "clear" }],
        ["splits on an approval after a rejection", "APPROVE" as const, person, [decision(2, 20, "REJECT")], { outcome: "split" }],
        ["blocks on a first rejection", "REJECT" as const, person, [], { outcome: "block" }],
        ["splits on a rejection after an approval", "REJECT" as const, person, [decision(2, 20)], { outcome: "split" }],
        ["splits on a rejection even when the earlier approver is in the person's household", "REJECT" as const, person, [decision(2, 50)], { outcome: "split" }],
        ["decides on a second rejection", "REJECT" as const, person, [decision(2, 20, "REJECT")], { outcome: "reject" }],
        ["refuses a second rejection when the first rejector is now in the person's household", "REJECT" as const, person, [decision(2, 50, "REJECT")], dependentRejector],
        ["refuses when the earlier approver is now in the person's household", "APPROVE" as const, person, [decision(2, 50)], dependent],
        ["refuses when the earlier approver is the person", "APPROVE" as const, { id: 5, householdId: null }, [decision(5, null)], dependent],
        ["clears when neither the person nor the earlier approver has a household", "APPROVE" as const, { id: 5, householdId: null }, [decision(2, null)], { outcome: "clear" }],
    ])("%s", (_label, result, subject, earlier, expected) => {
        expect(attestOutcome(result, subject, earlier)).toEqual(expected);
    });
});

describe("volunteerTick", () => {
    const lead = { householdId: 10, isHouseholdLead: true };
    const membership = { id: 70, status: "NONE" as const, isVolunteerFamily: false };
    const refuse = (message: string) => ({ tick: "refuse", code: "invalid_input", message });
    const noHousehold = refuse("This background check was not requested by a household, so it cannot mark a Volunteer Family.");
    const notALead = refuse("Only a review of one of the household's leads can mark a Volunteer Family.");
    const noMembership = refuse("The household this check was requested for has no membership to mark.");

    it.each([
        ["marks the requested household of one of its leads", 10, lead, membership, { tick: "mark", householdId: 10, membershipId: 70 }],
        ["skips a household already marked", 10, lead, { ...membership, isVolunteerFamily: true }, { tick: "skip" }],
        ["skips a denied household", 10, lead, { ...membership, status: "DENIED" as const }, { tick: "skip" }],
        ["refuses a check no household requested", null, lead, membership, noHousehold],
        ["refuses a person who is not found", 10, null, membership, notALead],
        ["refuses a lead of another household", 10, { ...lead, householdId: 20 }, membership, notALead],
        ["refuses a member who is not a lead", 10, { ...lead, isHouseholdLead: false }, membership, notALead],
        ["refuses a household with no membership", 10, lead, null, noMembership],
        ["gives no household before the person and the membership", null, null, null, noHousehold],
        ["gives the person before the membership", 10, null, null, notALead],
        ["gives the person before skipping a denied household", 10, null, { ...membership, status: "DENIED" as const }, notALead],
    ])("%s", (_label, householdId, subject, household, expected) => {
        expect(volunteerTick(householdId, subject, household)).toEqual(expected);
    });
});
