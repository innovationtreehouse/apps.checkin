import type { ToolLevel } from "@/generated/prisma/client";
import { CERTIFIER_GRANT_REFUSAL, NOT_A_CERTIFIER_MESSAGE, judgeCertificationRequest, judgeLevelChange, type LevelChange } from "@/lib/shop/rules/toolLevel";

/** Lowest first, in the order of the columns below. */
const LEVELS: ToolLevel[] = ["BASIC", "CERTIFIED", "DOF", "INSTRUCTOR", "MAY_CERTIFY_OTHERS"];

describe("judgeCertificationRequest", () => {
    const admin = { callerIsCertifier: false, isSysadminOrBoard: true };
    const certifier = { callerIsCertifier: true, isSysadminOrBoard: false };
    const both = { callerIsCertifier: true, isSysadminOrBoard: true };
    const neither = { callerIsCertifier: false, isSysadminOrBoard: false };

    it.each(LEVELS)("lets a sysadmin or Board member ask for %s, certifier on the tool or not", (level) => {
        expect(judgeCertificationRequest({ ...admin, level })).toBeNull();
        expect(judgeCertificationRequest({ ...both, level })).toBeNull();
    });

    it("lets a certifier on the tool ask for any level but certifier", () => {
        expect(LEVELS.map((level) => judgeCertificationRequest({ ...certifier, level }))).toEqual([null, null, null, null, CERTIFIER_GRANT_REFUSAL]);
    });

    it.each(LEVELS)("refuses anyone else asking for %s as not a certifier, before looking at the level", (level) => {
        expect(judgeCertificationRequest({ ...neither, level })).toBe(NOT_A_CERTIFIER_MESSAGE);
    });
});

describe("judgeLevelChange", () => {
    const W: LevelChange = "write";
    const C: LevelChange = "needsToolCertifier";
    const M: LevelChange = "targetNotMember";
    const R: LevelChange = "targetIsCertifier";

    type Row = [current: ToolLevel | undefined, ...outcomes: LevelChange[]];

    const activeBelowCertifier: Row[] = [
        [undefined, C, C, C, C, W],
        ["BASIC", C, C, C, C, W],
        ["CERTIFIED", C, C, C, C, W],
        ["DOF", C, C, C, C, W],
        ["INSTRUCTOR", C, C, C, C, W],
    ];
    const inactiveBelowCertifier: Row[] = [
        [undefined, M, M, M, M, M],
        ["BASIC", M, M, M, M, M],
        ["CERTIFIED", C, M, M, M, M],
        ["DOF", C, C, M, M, M],
        ["INSTRUCTOR", C, C, C, M, M],
    ];

    describe.each<[string, boolean, LevelChange[], LevelChange[]]>([
        ["a Board member", true, [W, W, W, W, W], [W, W, W, W, M]],
        ["a sysadmin", false, [R, R, R, R, R], [R, R, R, R, M]],
        ["a certifier on the tool", false, [R, R, R, R, R], [R, R, R, R, M]],
    ])("asked by %s", (_caller, isBoardMember, activeCertifier, inactiveCertifier) => {
        const judgeEach = (current: ToolLevel | undefined, targetIsActiveMember: boolean) =>
            LEVELS.map((level) => judgeLevelChange({ current, level, targetIsActiveMember, isBoardMember }));

        it.each<Row>([...activeBelowCertifier, ["MAY_CERTIFY_OTHERS", ...activeCertifier]])("moves an active member from %s to each level", (current, ...outcomes) => {
            expect(judgeEach(current, true)).toEqual(outcomes);
        });

        it.each<Row>([...inactiveBelowCertifier, ["MAY_CERTIFY_OTHERS", ...inactiveCertifier]])("moves someone outside an active household from %s to each level", (current, ...outcomes) => {
            expect(judgeEach(current, false)).toEqual(outcomes);
        });
    });
});
