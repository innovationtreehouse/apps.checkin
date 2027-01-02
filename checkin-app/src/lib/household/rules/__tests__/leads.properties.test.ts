/** @jest-environment node */
import * as fc from "fast-check";
import { decideLeadRemoval, judgePromotion, leavesNoReachableLead, MAX_HOUSEHOLD_LEADS, type LeadRemovalVerdict, type PromotionVerdict } from "@/lib/household/rules/leads";
import { isKnownAdult, isYouthPerson, type AgeFacts } from "@/lib/programAge";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20270101, numRuns: 1000 };

const TODAY = new Date("2026-11-30T00:00:00Z");
const HOUSEHOLD = 7;
const OTHER_HOUSEHOLD = 8;
const OUTSIDER_ID = 5;
const MISSING_ID = 6;

type Person = AgeFacts & { id: number; householdId: number; isHouseholdLead: boolean; email: string | null };
type Household = { people: Person[]; denied: boolean };
/** `personId` is a member, the outsider, or nobody. */
type Case = { household: Household; outsider: Person; personId: number; founding: boolean };

const ageFacts = fc.constantFrom<AgeFacts>(
    { dateOfBirth: new Date("1990-05-01T00:00:00Z"), isDeclaredAdult: false, ageToCome: null },
    { dateOfBirth: new Date("2012-05-01T00:00:00Z"), isDeclaredAdult: false, ageToCome: null },
    { dateOfBirth: null, isDeclaredAdult: true, ageToCome: null },
    { dateOfBirth: null, isDeclaredAdult: false, ageToCome: "ADULT" },
    { dateOfBirth: null, isDeclaredAdult: false, ageToCome: "CHILD" },
    { dateOfBirth: null, isDeclaredAdult: false, ageToCome: null },
);
const traits = fc.record({
    isHouseholdLead: fc.boolean(),
    email: fc.oneof(fc.constant("person@example.com"), fc.constantFrom(null, "", "  ")),
    age: ageFacts,
});
const anyHousehold: fc.Arbitrary<Household> = fc.record({
    people: fc
        .array(traits, { maxLength: 4 })
        .map((people) => people.map(({ age, ...rest }, i) => ({ ...rest, ...age, id: i + 1, householdId: HOUSEHOLD }))),
    denied: fc.boolean(),
});
const anyOutsider: fc.Arbitrary<Person> = traits.map(({ age, ...rest }) => ({ ...rest, ...age, id: OUTSIDER_ID, householdId: OTHER_HOUSEHOLD }));
const anyPersonId = fc.constantFrom(1, 2, 3, 4, OUTSIDER_ID, MISSING_ID);
const anyCase: fc.Arbitrary<Case> = fc.record({ household: anyHousehold, outsider: anyOutsider, personId: anyPersonId, founding: fc.boolean() });

const leadsOf = ({ people }: Household) => people.filter((p) => p.isHouseholdLead);
/** The only generated email that reaches anyone is the one with an @. */
const hasReachableLead = (household: Household) => leadsOf(household).some((p) => p.email?.includes("@"));
const findPerson = ({ household, outsider, personId }: Case) => [...household.people, outsider].find((p) => p.id === personId) ?? null;
const isLeadHere = (person: Person | null) => person?.householdId === HOUSEHOLD && person.isHouseholdLead;

const withLeadFlag = (household: Household, personId: number, isHouseholdLead: boolean): Household => ({
    ...household,
    people: household.people.map((p) => (p.id === personId ? { ...p, isHouseholdLead } : p)),
});

const judgeAdd = (c: Case): PromotionVerdict => judgePromotion({
    person: findPerson(c),
    householdId: HOUSEHOLD,
    denied: c.household.denied,
    founding: c.founding,
    leadCount: leadsOf(c.household).length,
    today: TODAY,
});
const judgeRemoval = (c: Case): LeadRemovalVerdict => decideLeadRemoval({
    person: findPerson(c),
    householdId: HOUSEHOLD,
    leadCount: leadsOf(c.household).length,
    leavesNoReachableLead: leavesNoReachableLead(leadsOf(c.household), c.personId, { isLead: false }),
});

describe("removing a lead, for any household and person", () => {
    it("leaves at least one lead", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                if (judgeRemoval(c) !== "remove") return;
                expect(leadsOf(withLeadFlag(c.household, c.personId, false)).length).toBeGreaterThanOrEqual(1);
            }),
            RUNS,
        );
    });

    it("leaves a lead with an email when there was one", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                if (judgeRemoval(c) !== "remove" || !hasReachableLead(c.household)) return;
                expect(hasReachableLead(withLeadFlag(c.household, c.personId, false))).toBe(true);
            }),
            RUNS,
        );
    });

    it("is allowed exactly when a lead remains and no email is lost", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                const after = withLeadFlag(c.household, c.personId, false);
                const keepsEmail = hasReachableLead(after) || !hasReachableLead(c.household);
                expect(judgeRemoval(c) === "remove").toBe(isLeadHere(findPerson(c)) && leadsOf(after).length > 0 && keepsEmail);
            }),
            RUNS,
        );
    });

    it("is always a mismatch for a person from another household", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                expect(judgeRemoval({ ...c, personId: OUTSIDER_ID })).toBe("mismatch");
            }),
            RUNS,
        );
    });
});

describe("adding a lead, for any household and person", () => {
    it("leaves no more leads than the limit", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                if (judgeAdd(c) !== "promote") return;
                expect(leadsOf(withLeadFlag(c.household, c.personId, true)).length).toBeLessThanOrEqual(MAX_HOUSEHOLD_LEADS);
            }),
            RUNS,
        );
    });

    it("never promotes anyone in a denied household", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                expect(judgeAdd({ ...c, household: { ...c.household, denied: true } })).not.toBe("promote");
            }),
            RUNS,
        );
    });

    it("never promotes a youth", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                const person = findPerson(c);
                if (!person || !isYouthPerson(person, TODAY)) return;
                expect(judgeAdd(c)).not.toBe("promote");
            }),
            RUNS,
        );
    });

    it("promotes someone of unknown age only as a founding lead", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                const person = findPerson(c);
                if (!person || isKnownAdult(person, TODAY) || isYouthPerson(person, TODAY)) return;
                if (judgeAdd(c) === "promote") expect(c.founding).toBe(true);
            }),
            RUNS,
        );
    });

    it("always answers already_lead for a lead of this household", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                if (!isLeadHere(findPerson(c))) return;
                expect(judgeAdd(c)).toBe("already_lead");
            }),
            RUNS,
        );
    });

    it("applies no age rule when there is no such person", async () => {
        await fc.assert(
            fc.property(anyCase, (c) => {
                if (c.household.denied || leadsOf(c.household).length >= MAX_HOUSEHOLD_LEADS) return;
                expect(judgeAdd({ ...c, personId: MISSING_ID })).toBe("promote");
            }),
            RUNS,
        );
    });
});

it("keeps between one lead and the limit through any sequence of adds and removals", async () => {
    const startingHousehold = anyHousehold.filter((h) => leadsOf(h).length >= 1 && leadsOf(h).length <= MAX_HOUSEHOLD_LEADS);
    const steps = fc.array(fc.record({ action: fc.constantFrom("add", "remove"), personId: anyPersonId, founding: fc.boolean() }), { maxLength: 12 });
    await fc.assert(
        fc.property(startingHousehold, anyOutsider, steps, (start, outsider, sequence) => {
            let household = start;
            for (const { action, personId, founding } of sequence) {
                const c = { household, outsider, personId, founding };
                if (action === "add" && judgeAdd(c) === "promote") household = withLeadFlag(household, personId, true);
                if (action === "remove" && judgeRemoval(c) === "remove") household = withLeadFlag(household, personId, false);
                expect(leadsOf(household).length).toBeGreaterThanOrEqual(1);
                expect(leadsOf(household).length).toBeLessThanOrEqual(MAX_HOUSEHOLD_LEADS);
            }
        }),
        RUNS,
    );
});

it("is tried on inputs that reach every verdict", async () => {
    const cases = await fc.sample(anyCase, RUNS);
    expect(new Set(cases.map(judgeAdd))).toEqual(
        new Set<PromotionVerdict>(["mismatch", "already_lead", "denied", "youth", "age_unknown", "limit", "promote"]),
    );
    expect(new Set(cases.map(judgeRemoval))).toEqual(
        new Set<LeadRemovalVerdict>(["mismatch", "not_lead", "last_lead", "last_lead_with_email", "remove"]),
    );
});
