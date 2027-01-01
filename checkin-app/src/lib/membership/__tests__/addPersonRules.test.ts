import { ORG_DOMAIN } from "@/lib/config";
import { TREEHOUSE_HOUSEHOLD_REFUSAL, TREEHOUSE_SIGN_IN_REFUSAL } from "@/lib/household/treehouseAccount";
import { AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";
import { type AddPersonBody, type AddPersonRefusal, judgeAddPerson, judgeAddRequest, judgeNewParent, SHARED_EMAIL_REFUSAL } from "../rules/addPerson";

const STAFF_ADDRESS = `front-desk@${ORG_DOMAIN}`;
const BOARD = { emailOnFile: false, isBoard: true };
const SYSADMIN = { emailOnFile: false, isBoard: false };

describe("judgeAddRequest", () => {
    const COMPLETE: AddPersonBody = { name: " Kid ", email: "kid@example.com", parentEmail: "parent@example.com" };

    it("gives the trimmed name of a complete request", () => {
        expect(judgeAddRequest(COMPLETE)).toEqual({ name: "Kid" });
    });

    // Each body also breaks a later check where it can, which pins the order.
    it.each<[string, AddPersonBody, AddPersonRefusal]>([
        ["a membership", { alreadyMember: true }, { status: 400, error: "alreadyMember is not supported; use Grant to give a household membership" }],
        ["neither an email nor a household", { name: " " }, { status: 400, error: "Email, Parent Email, or Household assignment is required" }],
        ["a blank name", { name: " ", email: "bad", parentEmail: "bad" }, { status: 400, error: "Name is required" }],
        ["a name that isn't text", { name: 7, householdId: 10 }, { status: 400, error: "Name is required" }],
        ["a malformed email", { ...COMPLETE, email: "bad", parentEmail: "bad" }, { status: 400, error: "Invalid email format" }],
        ["a malformed parent's email", { ...COMPLETE, parentEmail: "bad" }, { status: 400, error: "Invalid parent email format" }],
        ["one email for both", { ...COMPLETE, parentEmail: " KID@example.com" }, { status: 400, error: SHARED_EMAIL_REFUSAL, fields: ["parentEmail"] }],
    ])("refuses %s", (_case, body, refusal) => {
        expect(judgeAddRequest(body)).toEqual({ refusal });
    });
});

describe("judgeAddPerson", () => {
    const taken: AddPersonRefusal = { status: 409, error: "A participant with this email already exists", fields: ["email"] };
    const noAge: AddPersonRefusal = { status: 400, error: AGE_REQUIRED_REFUSAL, fields: ["dob"] };
    const signIn: AddPersonRefusal = { status: 409, error: TREEHOUSE_SIGN_IN_REFUSAL, fields: ["email"] };
    const staffParent: AddPersonRefusal = { status: 409, error: TREEHOUSE_HOUSEHOLD_REFUSAL, fields: ["parentEmail"] };

    it.each<[string, AddPersonBody, typeof BOARD, AddPersonRefusal]>([
        ["an email on file, ahead of a missing age", { email: "kid@example.com" }, { ...BOARD, emailOnFile: true }, taken],
        ["no age, ahead of a Treehouse sign-in", { email: STAFF_ADDRESS, householdId: 10 }, BOARD, noAge],
        ["an age group from a sysadmin off the Board", { householdId: 10, ageToCome: "CHILD" }, SYSADMIN, noAge],
        ["an unknown age group", { householdId: 10, ageToCome: "TEEN" }, BOARD, noAge],
        ["a Treehouse sign-in joining a household", { email: STAFF_ADDRESS, householdId: 10, over25: true }, BOARD, signIn],
        ["a Treehouse sign-in, ahead of a Treehouse parent", { email: STAFF_ADDRESS, parentEmail: `other@${ORG_DOMAIN}`, over25: true }, BOARD, signIn],
        ["a Treehouse account parent", { parentEmail: STAFF_ADDRESS, dob: "2015-01-01" }, BOARD, staffParent],
    ])("refuses %s", (_case, body, facts, refusal) => {
        expect(judgeAddPerson(body, facts)).toEqual({ refusal });
    });

    it.each<[string, AddPersonBody, typeof BOARD, string | null]>([
        ["a date of birth", { householdId: 10, dob: "2015-01-01", ageToCome: "CHILD" }, BOARD, null],
        ["over 25", { householdId: 10, over25: true }, SYSADMIN, null],
        ["the Board's age group for a child", { householdId: 10, ageToCome: "CHILD" }, BOARD, "CHILD"],
        ["the Board's age group for an adult", { householdId: 10, ageToCome: "ADULT" }, BOARD, "ADULT"],
        ["a Treehouse sign-in in a household of its own", { email: STAFF_ADDRESS, over25: true }, BOARD, null],
    ])("accepts %s", (_case, body, facts, ageToCome) => {
        expect(judgeAddPerson(body, facts)).toEqual({ ageToCome });
    });
});

describe("judgeNewParent", () => {
    const noName: AddPersonRefusal = { status: 400, error: "Parent name is required when creating a new parent" };
    const noAge: AddPersonRefusal = { status: 400, error: AGE_REQUIRED_REFUSAL, fields: ["parentDob"] };

    it.each<[string, AddPersonBody, boolean, AddPersonRefusal]>([
        ["no name, ahead of a missing age", {}, true, noName],
        ["a blank name", { parentName: " ", parentOver25: true }, true, noName],
        ["no age", { parentName: "Parent" }, true, noAge],
        ["a parent recorded as a child", { parentName: "Parent", parentAgeToCome: "CHILD" }, true, noAge],
        ["an age group from a sysadmin off the Board", { parentName: "Parent", parentAgeToCome: "ADULT" }, false, noAge],
    ])("refuses %s", (_case, body, isBoard, refusal) => {
        expect(judgeNewParent(body, isBoard)).toEqual({ refusal });
    });

    it.each<[string, AddPersonBody, boolean, string | null]>([
        ["a date of birth", { parentDob: "1980-01-01" }, false, null],
        ["over 25", { parentOver25: true, parentAgeToCome: "ADULT" }, true, null],
        ["the Board's age group for an adult", { parentAgeToCome: "ADULT" }, true, "ADULT"],
    ])("accepts %s, trimming the name", (_case, age, isBoard, ageToCome) => {
        expect(judgeNewParent({ parentName: " Parent ", ...age }, isBoard)).toEqual({ name: "Parent", ageToCome });
    });
});
