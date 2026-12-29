import { owesAgreement } from "@/lib/membership/rules/personAgreement";

type Person = NonNullable<Parameters<typeof owesAgreement>[0]>;

const today = new Date("2026-08-02T00:00:00.000Z");
const unknownAge = { dateOfBirth: null, isDeclaredAdult: false, ageToCome: null };
const AGES = {
    "18 today": { ...unknownAge, dateOfBirth: new Date("2008-08-02T00:00:00.000Z") },
    "18 tomorrow": { ...unknownAge, dateOfBirth: new Date("2008-08-03T00:00:00.000Z") },
    "declared adult": { ...unknownAge, isDeclaredAdult: true },
    "recorded adult": { ...unknownAge, ageToCome: "ADULT" },
    "recorded child": { ...unknownAge, ageToCome: "CHILD" },
    "unknown age": unknownAge,
} as const;

const person = (age: keyof typeof AGES, status: "ACTIVE" | "NONE" | "REVOKED" | "DENIED" | null, isHouseholdLead = false): Person => ({
    ...AGES[age],
    isHouseholdLead,
    household: { orgMembership: status && { status } },
});

describe("owesAgreement", () => {
    it.each([
        // age, automatic in a member household, opened by the Board
        ["18 today", true, true],
        ["declared adult", true, true],
        ["recorded adult", true, true],
        ["18 tomorrow", false, false],
        ["recorded child", false, false],
        ["unknown age", false, true],
    ] as const)("%s: automatic %s, manual %s", (age, automatic, manual) => {
        expect(owesAgreement(person(age, "ACTIVE"), today, false)).toBe(automatic);
        expect(owesAgreement(person(age, "ACTIVE"), today, true)).toBe(manual);
        for (const status of ["NONE", "REVOKED", "DENIED", null] as const) {
            expect(owesAgreement(person(age, status), today, false)).toBe(false);
            expect(owesAgreement(person(age, status), today, true)).toBe(manual);
        }
    });

    it.each(Object.keys(AGES) as (keyof typeof AGES)[])("never asks a household lead: %s", (age) => {
        for (const status of ["ACTIVE", "NONE"] as const) {
            expect(owesAgreement(person(age, status, true), today, false)).toBe(false);
            expect(owesAgreement(person(age, status, true), today, true)).toBe(false);
        }
    });

    it("asks nobody when the person is gone", () => {
        expect(owesAgreement(null, today, false)).toBe(false);
        expect(owesAgreement(null, today, true)).toBe(false);
    });
});
