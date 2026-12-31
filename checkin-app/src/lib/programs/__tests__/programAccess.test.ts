import { mayManageProgram } from "../rules/programAccess";

const program = { leadMentorId: 5 };

describe("mayManageProgram", () => {
    it.each([
        ["a sysadmin", { id: 1, isSysadmin: true }, program, true],
        ["the Board", { id: 1, isBoardMember: true }, program, true],
        ["Finance", { id: 1, isFinance: true }, program, true],
        ["the program's leader", { id: 5 }, program, true],
        ["the program's administrator", { id: 1 }, { ...program, viewerAdministers: true }, true],
        ["someone who doesn't administer it", { id: 1 }, { ...program, viewerAdministers: false }, false],
        ["a stranger", { id: 1 }, program, false],
        ["a keyholder", { id: 1, isKeyholder: true }, program, false],
        ["a stranger, for a program with no leader", { id: 1 }, { leadMentorId: null }, false],
        ["a signed-out visitor", undefined, { ...program, viewerAdministers: true }, false],
    ])("%s", (_who, user, onProgram, expected) => {
        expect(mayManageProgram(user, onProgram)).toBe(expected);
    });
});
