import { fullPriceToSave } from "@/lib/programCheckout";
import { parsePrice, PRICE_INVALID, PROGRAM_FREE_WITH_PRICE, PROGRAM_PRICE_REQUIRED, programPriceRefusal } from "../programPrice";

describe("parsePrice", () => {
    it.each<[unknown, number | null | undefined]>([
        [undefined, undefined],
        [null, null],
        ["", null],
        [0, 0],
        ["0", 0],
        ["40", 4000],
        [12.345, 1235],
        ["12.345", 1235],
        [-5, NaN],
        ["-0.01", NaN],
        ["abc", NaN],
        ["   ", NaN],
    ])("reads %p as %p", (sent, cents) => {
        expect(parsePrice(sent)).toBe(cents);
    });
});

describe("programPriceRefusal", () => {
    const open = false;
    const membersOnly = true;

    it.each<[string, unknown, boolean, number | null, number | null, string | null]>([
        ["Free with no prices", true, open, null, null, null],
        ["Free with a member price", true, open, 1000, null, PROGRAM_FREE_WITH_PRICE],
        ["Free with a $0 full price", true, open, null, 0, PROGRAM_FREE_WITH_PRICE],
        ["Free with a bad price", true, open, NaN, null, PRICE_INVALID],
        ["no Free choice and no prices", undefined, open, null, null, PROGRAM_PRICE_REQUIRED],
        ["not Free and no prices", false, open, null, null, PROGRAM_PRICE_REQUIRED],
        ["Free as text rather than true", "true", open, null, null, PROGRAM_PRICE_REQUIRED],
        ["open with only a member price", false, open, 1000, null, PROGRAM_PRICE_REQUIRED],
        ["open with only a full price", false, open, null, 2000, PROGRAM_PRICE_REQUIRED],
        ["open with both prices", false, open, 1000, 2000, null],
        ["open with both prices $0", false, open, 0, 0, null],
        ["open with a bad member price", false, open, NaN, 2000, PRICE_INVALID],
        ["open with a bad full price", false, open, 1000, NaN, PRICE_INVALID],
        ["open with one price bad and the other missing", false, open, null, NaN, PRICE_INVALID],
        ["members-only with only a member price", false, membersOnly, 1000, null, null],
        ["members-only with no prices", false, membersOnly, null, null, PROGRAM_PRICE_REQUIRED],
        ["members-only with a bad member price", false, membersOnly, NaN, null, PRICE_INVALID],
    ])("answers %s", (_label, free, orgMemberOnly, orgMemberCents, nonOrgMemberCents, refusal) => {
        expect(programPriceRefusal({ free, orgMemberCents, nonOrgMemberCents, orgMemberOnly })).toBe(refusal);
    });

    it("sees a bad member price that fullPriceToSave has not copied to the full price", () => {
        const orgMemberCents = parsePrice("-5") ?? null;
        const nonOrgMemberCents = fullPriceToSave({ orgMemberOnly: true, orgMemberPriceCents: orgMemberCents, nonOrgMemberPriceCents: null });
        expect(nonOrgMemberCents).toBeNull();
        expect(programPriceRefusal({ free: false, orgMemberCents, nonOrgMemberCents, orgMemberOnly: true })).toBe(PRICE_INVALID);
    });
});
