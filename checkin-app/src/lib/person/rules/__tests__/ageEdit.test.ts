import { normalizeAdultDob } from "@/lib/person/adultDob";
import { ageEditRefusal } from "@/lib/person/rules/ageEdit";

const today = new Date("2027-01-01");
const dob = new Date("2012-05-01");
const NO_AGE = { dateOfBirth: null, isDeclaredAdult: false };
const DATED = { dateOfBirth: dob, isDeclaredAdult: false };
const DECLARED = { dateOfBirth: null, isDeclaredAdult: true };

describe("ageEditRefusal", () => {
    it.each([
        ["no age sent", normalizeAdultDob(undefined, today), DATED, null, null],
        ["no age sent for someone with none", normalizeAdultDob(undefined, today), NO_AGE, null, null],
        ["the date on file resent", normalizeAdultDob("2012-05-01", today, false, dob), DATED, null, null],
        ["the declaration on file resent", normalizeAdultDob("", today, true), DECLARED, null, null],
        ["a blank age resent for someone with none", normalizeAdultDob("", today, false), NO_AGE, null, null],
        ["a date blanked", normalizeAdultDob("", today, false, dob), DATED, "age_required", "age_required"],
        ["a declaration withdrawn", { isDeclaredAdult: false }, DECLARED, "age_required", "age_required"],
        ["a first date", normalizeAdultDob("2012-05-01", today, false), NO_AGE, null, "lead_only"],
        ["a first declaration", normalizeAdultDob("", today, true), NO_AGE, null, "lead_only"],
        ["a changed date", normalizeAdultDob("2011-05-01", today, false, dob), DATED, null, "lead_only"],
        ["a date in place of a declaration", normalizeAdultDob("2012-05-01", today, false), DECLARED, null, "lead_only"],
        ["a first date with no record on file", normalizeAdultDob("2012-05-01", today, false), null, null, "lead_only"],
        ["a blank age with no record on file", normalizeAdultDob("", today, false), undefined, null, null],
    ])("%s", (_name, age, onFile, whenMaySet, whenMayNot) => {
        expect(ageEditRefusal(age, onFile, true)).toBe(whenMaySet);
        expect(ageEditRefusal(age, onFile, false)).toBe(whenMayNot);
    });
});
