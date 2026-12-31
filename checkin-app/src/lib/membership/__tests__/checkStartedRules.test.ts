import { checkStartedPlan, markRefusal } from "@/lib/membership/rules/checkStarted";

const today = new Date("2099-03-01T00:00:00Z");

const family = { id: 1, householdId: 10, isHouseholdLead: false, marksAnyone: false };
const lead = { ...family, isHouseholdLead: true };
const reviewer = { ...family, householdId: 11, marksAnyone: true };

const adult = { id: 2, householdId: 10, dateOfBirth: new Date("2060-01-01"), isDeclaredAdult: false, ageToCome: null };
const minor = { ...adult, dateOfBirth: new Date("2090-01-01") };
const unknownAge = { ...adult, dateOfBirth: null };

const notFound = { code: "not_found", message: "Person not found." } as const;
const notLead = { code: "not_lead", message: "Only a household lead can mark another person's check started." } as const;
const underage = { code: "wrong_phase", message: "A person under 18 is never background-checked." } as const;

describe("markRefusal", () => {
    it.each<[string, Parameters<typeof markRefusal>[0], Parameters<typeof markRefusal>[1], ReturnType<typeof markRefusal>]>([
        ["an unknown actor", null, adult, notFound],
        ["an unknown actor, before an unknown subject", null, null, notFound],
        ["an unknown actor, before a known minor", null, minor, notFound],
        ["an unknown subject, to a reviewer", reviewer, null, notFound],
        ["an unknown subject, to a family caller", family, null, notLead],
        ["an unknown subject, to a household lead", lead, null, notLead],
        ["another member of the household who doesn't lead it", family, adult, notLead],
        ["a lead of another household", { ...lead, householdId: 11 }, adult, notLead],
        ["a lead with no household, for a subject with none", { ...lead, householdId: null }, { ...adult, householdId: null }, notLead],
        ["someone who may not mark, before a known minor", family, minor, notLead],
        ["a known minor marking themself", { ...family, id: 2 }, minor, underage],
        ["a lead marking a known minor", lead, minor, underage],
        ["a reviewer marking a known minor", reviewer, minor, underage],
        ["a child whose birth date is to come", lead, { ...unknownAge, ageToCome: "CHILD" }, underage],
    ])("refuses %s", (_label, actor, subject, refusal) => {
        expect(markRefusal(actor, subject, today)).toEqual(refusal);
    });

    it.each<[string, Parameters<typeof markRefusal>[0], Parameters<typeof markRefusal>[1]]>([
        ["an adult marking themself", { ...family, id: 2 }, adult],
        ["an adult with no household marking themself", { ...family, id: 2, householdId: null }, { ...adult, householdId: null }],
        ["a lead marking an adult in their household", lead, adult],
        ["a reviewer marking an adult in another household", reviewer, adult],
        ["a reviewer marking an adult with no household", reviewer, { ...adult, householdId: null }],
        ["a person of unknown age", lead, unknownAge],
        ["a declared adult", lead, { ...unknownAge, isDeclaredAdult: true }],
        ["a declared adult with a birth date under 18", lead, { ...minor, isDeclaredAdult: true }],
        ["a person who turns 18 today", lead, { ...adult, dateOfBirth: new Date("2081-03-01") }],
    ])("allows %s", (_label, actor, subject) => {
        expect(markRefusal(actor, subject, today)).toBeNull();
    });
});

describe("checkStartedPlan", () => {
    const waiting = { id: 55, status: "PENDING_BG_REVIEW", requestedForHouseholdId: null } as const;
    const blocked = { id: 50, status: "BLOCKED", requestedForHouseholdId: null } as const;

    it.each<[string, Parameters<typeof checkStartedPlan>[0], number | null, ReturnType<typeof checkStartedPlan>]>([
        ["leaves a blocked review", [blocked], 10, { action: "leave", reviewId: 50 }],
        ["leaves a blocked review beside a newer open one", [waiting, blocked], 10, { action: "leave", reviewId: 50 }],
        ["leaves the newest of two blocked reviews", [waiting, blocked, { ...blocked, id: 40 }], 10, { action: "leave", reviewId: 50 }],
        ["creates a review when none is open", [], 10, { action: "create" }],
        ["creates a review for a subject with no household", [], null, { action: "create" }],
        ["stamps the newest open review", [{ ...waiting, requestedForHouseholdId: 10 }, { ...waiting, id: 45 }], 10, { action: "stamp", reviewId: 55, fillsHousehold: false }],
        ["fills in a missing household", [waiting], 10, { action: "stamp", reviewId: 55, fillsHousehold: true }],
        ["has no household to fill in", [waiting], null, { action: "stamp", reviewId: 55, fillsHousehold: false }],
        ["keeps the household a review already has", [{ ...waiting, requestedForHouseholdId: 11 }], 10, { action: "stamp", reviewId: 55, fillsHousehold: false }],
        ["keeps a review's household for a subject with none", [{ ...waiting, requestedForHouseholdId: 11 }], null, { action: "stamp", reviewId: 55, fillsHousehold: false }],
    ])("%s", (_label, openReviews, subjectHouseholdId, plan) => {
        expect(checkStartedPlan(openReviews, subjectHouseholdId)).toEqual(plan);
    });
});
