import {
    decideLeadRemoval,
    hasEmail,
    judgePromotion,
    leavesNoReachableLead,
    MAX_HOUSEHOLD_LEADS,
    type LeadChange,
    type LeadRemovalFacts,
    type LeadRemovalVerdict,
    type PromotionFacts,
    type PromotionVerdict,
} from "@/lib/household/rules/leads";

const HOUSEHOLD = 7;
const OTHER_HOUSEHOLD = 8;

describe("judgePromotion", () => {
    const adult = { isHouseholdLead: false, householdId: HOUSEHOLD, dateOfBirth: new Date("1990-05-01T00:00:00Z"), isDeclaredAdult: false, ageToCome: null };
    const noAge = { ...adult, dateOfBirth: null };
    const declaredAdult = { ...noAge, isDeclaredAdult: true };
    const recordedAdult = { ...noAge, ageToCome: "ADULT" as const };
    const recordedChild = { ...noAge, ageToCome: "CHILD" as const };
    const youth = { ...adult, dateOfBirth: new Date("2012-05-01T00:00:00Z") };
    const full = MAX_HOUSEHOLD_LEADS;

    const facts: PromotionFacts = { person: adult, householdId: HOUSEHOLD, denied: false, founding: false, leadCount: 1, today: new Date("2026-11-30T00:00:00Z") };

    it.each<[string, Partial<PromotionFacts>, PromotionVerdict]>([
        ["an adult by date of birth", {}, "promote"],
        ["a declared adult", { person: declaredAdult }, "promote"],
        ["an adult whose exact age is to come", { person: recordedAdult }, "promote"],
        ["someone who turns 18 today", { person: { ...adult, dateOfBirth: new Date("2008-11-30T00:00:00Z") } }, "promote"],
        ["someone who turns 18 tomorrow", { person: { ...adult, dateOfBirth: new Date("2008-12-01T00:00:00Z") } }, "youth"],

        ["a member of another household", { person: { ...adult, householdId: OTHER_HOUSEHOLD } }, "mismatch"],
        ["a lead of another household, in a denied and full one", { person: { ...adult, householdId: OTHER_HOUSEHOLD, isHouseholdLead: true }, denied: true, leadCount: full }, "mismatch"],

        ["an existing lead", { person: { ...adult, isHouseholdLead: true } }, "already_lead"],
        ["an existing lead of a denied household", { person: { ...adult, isHouseholdLead: true }, denied: true }, "already_lead"],
        ["an existing lead of a full household", { person: { ...adult, isHouseholdLead: true }, leadCount: full }, "already_lead"],
        ["an existing lead who is a youth", { person: { ...youth, isHouseholdLead: true } }, "already_lead"],

        ["an adult in a denied household", { denied: true }, "denied"],
        ["a youth in a denied and full household", { person: youth, denied: true, leadCount: full }, "denied"],
        ["a founding lead in a denied household", { person: noAge, denied: true, founding: true, leadCount: 0 }, "denied"],

        ["a youth", { person: youth }, "youth"],
        ["a youth in a full household", { person: youth, leadCount: full }, "youth"],
        ["a recorded child", { person: recordedChild }, "youth"],
        ["a founding lead recorded as a child", { person: recordedChild, founding: true, leadCount: 0 }, "youth"],

        ["someone with no age on file", { person: noAge }, "age_unknown"],
        ["someone with no age on file in a full household", { person: noAge, leadCount: full }, "age_unknown"],
        ["a founding lead with no age on file", { person: noAge, founding: true, leadCount: 0 }, "promote"],

        ["an adult in a full household", { leadCount: full }, "limit"],
        ["an adult in a household over the limit", { leadCount: full + 1 }, "limit"],
        ["a founding lead in a full household", { person: noAge, founding: true, leadCount: full }, "limit"],

        ["a person not found", { person: null }, "promote"],
        ["a person not found, in a full household", { person: null, leadCount: full }, "limit"],
        ["a person not found, in a denied and full household", { person: null, denied: true, leadCount: full }, "denied"],
    ])("%s", (_name, change, verdict) => {
        expect(judgePromotion({ ...facts, ...change })).toBe(verdict);
    });
});

describe("decideLeadRemoval", () => {
    const lead = { isHouseholdLead: true, householdId: HOUSEHOLD };
    const member = { ...lead, isHouseholdLead: false };
    const facts: LeadRemovalFacts = { person: lead, householdId: HOUSEHOLD, leadCount: 2, leavesNoReachableLead: false };

    it.each<[string, Partial<LeadRemovalFacts>, LeadRemovalVerdict]>([
        ["one of two leads", {}, "remove"],
        ["a lead of another household", { person: { ...lead, householdId: OTHER_HOUSEHOLD } }, "mismatch"],
        ["a member of another household who leads nothing", { person: { ...member, householdId: OTHER_HOUSEHOLD } }, "mismatch"],
        ["a member who is not a lead", { person: member }, "not_lead"],
        ["a member who is not a lead, beside an only lead", { person: member, leadCount: 1 }, "not_lead"],
        ["a person not found", { person: null }, "not_lead"],
        ["the only lead", { leadCount: 1 }, "last_lead"],
        ["the only lead, who has the only email", { leadCount: 1, leavesNoReachableLead: true }, "last_lead"],
        ["the only one of two leads with an email", { leavesNoReachableLead: true }, "last_lead_with_email"],
    ])("%s", (_name, change, verdict) => {
        expect(decideLeadRemoval({ ...facts, ...change })).toBe(verdict);
    });
});

describe("leavesNoReachableLead", () => {
    const A = { id: 1, email: "a@example.com" };
    const B = { id: 2, email: "b@example.com" };
    const NO_EMAIL = { id: 2, email: null };

    it.each<[string, { id: number; email: string | null }[], number, LeadChange, number | undefined, boolean]>([
        ["demoting the only lead with an email of two", [A, NO_EMAIL], 1, { isLead: false }, undefined, true],
        ["demoting the lead with no email", [A, NO_EMAIL], 2, { isLead: false }, undefined, false],
        ["demoting one of two leads with an email", [A, B], 1, { isLead: false }, undefined, false],
        ["demoting a lead while giving them a new email", [A, NO_EMAIL], 1, { isLead: false, email: "new@example.com" }, undefined, true],
        ["clearing the only email", [A, NO_EMAIL], 1, { email: null }, undefined, true],
        ["blanking the only email to spaces", [A], 1, { email: "  " }, undefined, true],
        ["changing the only email", [A], 1, { email: "new@example.com" }, undefined, false],
        ["keeping the stored email", [A], 1, {}, undefined, false],
        ["changing someone who is not a lead", [A], 9, { email: null }, undefined, false],
        ["leads with no email already", [{ id: 1, email: " " }, NO_EMAIL], 1, { isLead: false }, undefined, false],
        ["no leads", [], 1, { isLead: false }, undefined, false],
        ["clearing one email while the other lead leaves", [A, B], 1, { email: null }, 2, true],
        ["keeping one email while the other lead leaves", [A, B], 1, {}, 2, false],
        ["the only lead with an email leaving", [{ id: 1, email: null }, B], 1, {}, 2, true],
        ["taking the email of the lead who leaves", [{ id: 1, email: null }, B], 1, { email: "b@example.com" }, 2, false],
    ])("%s", (_name, leads, personId, after, leavingId, expected) => {
        expect(leavesNoReachableLead(leads, personId, after, leavingId)).toBe(expected);
    });
});

it.each([["a@example.com", true], [" ", false], ["", false], [null, false], [undefined, false], [5, false]])("hasEmail(%p) is %p", (email, expected) => {
    expect(hasEmail(email)).toBe(expected);
});
