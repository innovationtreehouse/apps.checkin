import { parseCheckinAccountIds } from "../accountIds";

describe("parseCheckinAccountIds", () => {
    it.each([
        ["12", [12]],
        ["12,13", [12, 13]],
        [" 12 , 13 ", [12, 13]],
        ["\t7\n", [7]],
        ["", []],
        [",", []],
        [",12,", [12]],
        ["+12", [12]],
        ["-3", [-3]],
        ["0", [0]],
        ["007", [7]],
        ["12abc", [12]],
        ["abc12", []],
        ["1.9", [1]],
        ["1e3", [1]],
        ["0x1A", [0]],
        ["12 13", [12]],
        ["12;13", [12]],
        ["12,12", [12, 12]],
        ["13,12", [13, 12]],
    ])("parses %j as %j", (raw, expected) => {
        expect(parseCheckinAccountIds(raw)).toEqual(expected);
    });
});
