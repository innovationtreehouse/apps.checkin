import { CHILD_DECLARATION_REFUSAL, UNDER_18_DECLARATION_REFUSAL } from "@/lib/person/adultDob";
import type { EmailLockFields } from "@/lib/person/emailLock";
import { memberEmailEdit, recordEditRefusal } from "@/lib/person/rules/memberEdit";
import type { AgeFacts } from "@/lib/programAge";

const today = new Date("2027-01-01");
const YOUTH: AgeFacts = { dateOfBirth: new Date("2013-01-01"), isDeclaredAdult: false, ageToCome: null };
const CHILD_TO_COME: AgeFacts = { dateOfBirth: null, isDeclaredAdult: false, ageToCome: "CHILD" };
const ADULT: AgeFacts = { dateOfBirth: new Date("2005-01-01"), isDeclaredAdult: false, ageToCome: null };
const NO_AGE: AgeFacts = { dateOfBirth: null, isDeclaredAdult: false, ageToCome: null };

const READ_ONLY = { reason: "youth_read_only" };
const UNDER_18 = { reason: "declaration", message: UNDER_18_DECLARATION_REFUSAL };
const CHILD = { reason: "declaration", message: CHILD_DECLARATION_REFUSAL };

describe("recordEditRefusal", () => {
    const nothing = { dob: undefined, over25: undefined };
    const declares = { dob: "", over25: true };

    it.each([
        ["a youth, no age sent", YOUTH, nothing, READ_ONLY, null],
        ["a youth, declared over 25 with the date blanked", YOUTH, declares, READ_ONLY, UNDER_18],
        ["a youth, declared over 25 with the date left alone", YOUTH, { dob: undefined, over25: true }, READ_ONLY, null],
        ["a child whose date is to come, no age sent", CHILD_TO_COME, nothing, READ_ONLY, null],
        ["a child whose date is to come, declared over 25", CHILD_TO_COME, declares, READ_ONLY, CHILD],
        ["a child whose date is to come, given a date", CHILD_TO_COME, { dob: "2013-01-01", over25: false }, READ_ONLY, null],
        ["an adult, no age sent", ADULT, nothing, null, null],
        ["an adult, declared over 25 with the date blanked", ADULT, declares, null, null],
        ["someone with no age, declared over 25", NO_AGE, declares, null, null],
    ])("%s", (_name, onFile, age, onOwnRecord, onAnother) => {
        expect(recordEditRefusal({ ownRecord: true, ...age }, onFile, today)).toEqual(onOwnRecord);
        expect(recordEditRefusal({ ownRecord: false, ...age }, onFile, today)).toEqual(onAnother);
    });
});

describe("memberEmailEdit", () => {
    const member = (email: string | null, counts: Partial<EmailLockFields["_count"]> = {}): EmailLockFields & { email: string | null } => ({
        email,
        lastBackgroundCheck: null,
        canAccessStaging: false,
        household: { orgMembership: null },
        _count: { accounts: 0, roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0, ...counts },
        budgetOwnersOwned: [],
        budgetOwnerTreasurerships: [],
        instancesLed: [],
    });
    const STORED = "kid@example.com";
    const same = { emailChanged: false };
    const changed = { emailChanged: true };

    it.each([
        ["not sent", undefined, same, same],
        ["resent unchanged", STORED, same, same],
        ["resent in another case with spaces", " Kid@Example.com ", same, same],
        ["with a plus tag added", "kid+tag@example.com", same, same],
        ["another address", "other@example.com", changed, "grant_held"],
        ["cleared", "", same, "grant_held"],
        ["cleared with null", null, same, "grant_held"],
        ["badly formed", "not-an-email", "bad_email", "bad_email"],
        ["not text", 7, "bad_email", "bad_email"],
    ])("%s", (_name, email, withoutGrant, withGrant) => {
        const expected = (outcome: string | { emailChanged: boolean }, holdsGrant: boolean) =>
            typeof outcome === "string" ? outcome : { ...outcome, holdsGrant };
        expect(memberEmailEdit(email, member(STORED))).toEqual(expected(withoutGrant, false));
        expect(memberEmailEdit(email, member(STORED, { roles: 1 }))).toEqual(expected(withGrant, true));
        expect(memberEmailEdit(email, member(STORED, { accounts: 1, roles: 1 }))).toEqual(
            email === undefined ? { emailChanged: false, holdsGrant: true } : "sign_in_linked",
        );
    });

    it("takes a first address, except from a grant holder", () => {
        expect(memberEmailEdit(STORED, member(null))).toEqual({ holdsGrant: false, emailChanged: true });
        expect(memberEmailEdit(STORED, member(null, { roles: 1 }))).toBe("grant_held");
    });

    it("takes a blank for someone with no address on file", () => {
        expect(memberEmailEdit("", member(null, { roles: 1 }))).toEqual({ holdsGrant: true, emailChanged: false });
    });

    it("takes a badly formed address already on file when it is resent", () => {
        expect(memberEmailEdit("not-an-email", member("not-an-email"))).toEqual({ holdsGrant: false, emailChanged: false });
    });
});
