import { isRecheckPolicySet, recheckMonthsError } from "@/lib/membership/bgRecheckPolicy";

describe("isRecheckPolicySet", () => {
    it("is unset at 0, below 0, null, undefined and NaN", () => {
        for (const months of [0, -3, null, undefined, NaN]) expect(isRecheckPolicySet(months)).toBe(false);
    });

    it("is set at any positive number of months", () => {
        expect(isRecheckPolicySet(1)).toBe(true);
        expect(isRecheckPolicySet(29)).toBe(true);
    });
});

describe("recheckMonthsError", () => {
    it.each(["abc", "", " ", "-12", "0", "1.5", "36abc", "0x10", "1e3", -12, 0, 1.5, NaN, Infinity, null, undefined, true, [36]])("refuses %j", (value) => {
        expect(recheckMonthsError(value)).toBe("Enter a whole number of months above 0.");
    });

    it.each(["36", " 36 ", "1", 36, 1])("accepts %j", (value) => {
        expect(recheckMonthsError(value)).toBeUndefined();
    });
});
