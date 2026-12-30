import { ROLE_FLAGS, type RoleFlag } from "@/lib/roles";
import { roleChangeRefusal, type RoleChangeFacts } from "@/lib/person/rules/roles";

const none = Object.fromEntries(ROLE_FLAGS.map((f) => [f, false])) as Record<RoleFlag, boolean>;
const holding = (...flags: RoleFlag[]) => ({ ...none, ...Object.fromEntries(flags.map((f) => [f, true])) });
const inHousehold = (status: "ACTIVE" | "NONE" | "REVOKED" | "DENIED") => ({ household: { orgMembership: { status } } });

const board = { isBoardMember: true, isSysadmin: false };
const sysadmin = { isBoardMember: false, isSysadmin: true };
const both = { isBoardMember: true, isSysadmin: true };
const neither = { isBoardMember: false, isSysadmin: false };

const FORBIDDEN = { reason: "matrix", message: "Forbidden" };
const BOARD_REMOVAL = { reason: "matrix", message: "Only board members can remove board membership" };
const KEY_VOLUNTEER = { reason: "matrix", message: "Only board members can grant or remove the Key Volunteer role" };
const LAST_BOARD = { reason: "last-board-member" };
const DENIED_HOUSEHOLD = { reason: "denied-household" };
const UNSIGNED = { reason: "agreement-required" };
const REMOVAL_ORDER = { reason: "removal-order" };

/** A change nothing but the actor's authority can refuse. */
const change = (flag: RoleFlag, on: boolean, facts: Partial<RoleChangeFacts> = {}): RoleChangeFacts => ({
    flag,
    on,
    move: false,
    actor: board,
    held: on ? holding("isKeyVolunteer") : holding(flag),
    boardExists: true,
    boardCount: 2,
    target: inHousehold("ACTIVE"),
    signedAgreement: true,
    ...facts,
});
const grant = (flag: RoleFlag, facts?: Partial<RoleChangeFacts>) => roleChangeRefusal(change(flag, true, facts));
const remove = (flag: RoleFlag, facts?: Partial<RoleChangeFacts>) => roleChangeRefusal(change(flag, false, facts));

describe("roleChangeRefusal: who may change which role", () => {
    const everyChange = ROLE_FLAGS.flatMap((flag) => [[flag, true], [flag, false]] as [RoleFlag, boolean][]);

    it.each(everyChange)("%s, granted %s: by actor", (flag, on) => {
        const by = (actor: RoleChangeFacts["actor"]) => roleChangeRefusal(change(flag, on, { actor }));
        const bySysadmin = flag === "isKeyVolunteer" ? KEY_VOLUNTEER : flag === "isBoardMember" && !on ? BOARD_REMOVAL : null;
        expect(by(board)).toBeNull();
        expect(by(both)).toBeNull();
        expect(by("system")).toBeNull();
        expect(by(sysadmin)).toEqual(bySysadmin);
        expect(by(neither)).toEqual(FORBIDDEN);
    });

    it.each([true, false])("lets a sysadmin change Key Volunteer (granted %s) while no board member exists", (on) => {
        const noBoard = { boardExists: false, boardCount: 0 };
        expect(roleChangeRefusal(change("isKeyVolunteer", on, { ...noBoard, actor: sysadmin }))).toBeNull();
        expect(roleChangeRefusal(change("isKeyVolunteer", on, { ...noBoard, actor: neither }))).toEqual(FORBIDDEN);
    });
});

describe("roleChangeRefusal: the last board member", () => {
    it.each([
        [0, LAST_BOARD],
        [1, LAST_BOARD],
        [2, null],
    ])("with %s on the board, removal gives %o for the Board and the system", (boardCount, expected) => {
        for (const actor of [board, both, "system"] as const) expect(remove("isBoardMember", { actor, boardCount })).toEqual(expected);
    });

    it("only guards removing Board", () => {
        expect(grant("isBoardMember", { boardCount: 1 })).toBeNull();
        expect(remove("isSysadmin", { boardCount: 1 })).toBeNull();
    });
});

describe("roleChangeRefusal: the household of a new board member", () => {
    it.each([
        ["denied", inHousehold("DENIED"), DENIED_HOUSEHOLD],
        ["missing or archived", { household: null }, DENIED_HOUSEHOLD],
        ["active", inHousehold("ACTIVE"), null],
        ["revoked", inHousehold("REVOKED"), null],
        ["not a member", inHousehold("NONE"), null],
        ["without a membership", { household: { orgMembership: null } }, null],
        ["of a person not found", null, null],
    ])("%s", (_name, target, expected) => {
        for (const actor of [board, sysadmin, "system"] as const) {
            for (const move of [false, true]) expect(grant("isBoardMember", { actor, move, target })).toEqual(expected);
        }
    });

    it("only guards granting Board", () => {
        expect(remove("isBoardMember", { target: inHousehold("DENIED") })).toBeNull();
        for (const flag of ROLE_FLAGS.filter((f) => f !== "isBoardMember")) expect(grant(flag, { target: inHousehold("DENIED") })).toBeNull();
    });
});

describe("roleChangeRefusal: the Key Volunteer agreement", () => {
    const gated: RoleFlag[] = ["isBoardMember", "isBackgroundCheckReviewer", "isFinance"];
    const open = ROLE_FLAGS.filter((f) => !gated.includes(f));

    it.each(gated)("%s needs a Key Volunteer with a signed agreement, unless a merge carries it", (flag) => {
        for (const actor of [board, sysadmin, "system"] as const) {
            expect(grant(flag, { actor })).toBeNull();
            expect(grant(flag, { actor, signedAgreement: false })).toEqual(UNSIGNED);
            expect(grant(flag, { actor, held: none })).toEqual(UNSIGNED);
            expect(grant(flag, { actor, held: none, signedAgreement: false })).toEqual(UNSIGNED);
            expect(grant(flag, { actor, held: none, signedAgreement: false, move: true })).toBeNull();
        }
        expect(remove(flag, { signedAgreement: false })).toBeNull();
    });

    it.each(open)("%s needs no agreement", (flag) => {
        expect(grant(flag, { held: none, signedAgreement: false })).toBeNull();
    });

    it.each(gated)("Key Volunteer can't be removed while %s is held, by a merge either", (flag) => {
        for (const actor of [board, "system"] as const) {
            for (const move of [false, true]) expect(remove("isKeyVolunteer", { actor, move, held: holding("isKeyVolunteer", flag) })).toEqual(REMOVAL_ORDER);
        }
    });

    it("Key Volunteer can be removed while only other roles are held", () => {
        expect(remove("isKeyVolunteer", { held: holding(...open) })).toBeNull();
    });
});

describe("roleChangeRefusal: two refusals at once", () => {
    it("answers the actor's authority first", () => {
        expect(remove("isBoardMember", { actor: neither, boardCount: 1 })).toEqual(FORBIDDEN);
        expect(remove("isBoardMember", { actor: sysadmin, boardCount: 1 })).toEqual(BOARD_REMOVAL);
        expect(grant("isKeyVolunteer", { actor: neither })).toEqual(FORBIDDEN);
        expect(grant("isBoardMember", { actor: neither, target: inHousehold("DENIED"), signedAgreement: false })).toEqual(FORBIDDEN);
        expect(remove("isKeyVolunteer", { actor: sysadmin, held: holding("isKeyVolunteer", "isFinance") })).toEqual(KEY_VOLUNTEER);
    });

    it("answers the denied household before the agreement", () => {
        expect(grant("isBoardMember", { target: inHousehold("DENIED"), held: none, signedAgreement: false })).toEqual(DENIED_HOUSEHOLD);
    });
});

describe("roleChangeRefusal: a fact the caller left out", () => {
    it("refuses the change that turns on it", () => {
        expect(grant("isKeyVolunteer", { actor: sysadmin, boardExists: undefined })).toEqual(KEY_VOLUNTEER);
        expect(remove("isBoardMember", { boardCount: undefined })).toEqual(LAST_BOARD);
        expect(grant("isBoardMember", { target: undefined })).toEqual(DENIED_HOUSEHOLD);
        expect(grant("isFinance", { signedAgreement: undefined })).toEqual(UNSIGNED);
    });
});
