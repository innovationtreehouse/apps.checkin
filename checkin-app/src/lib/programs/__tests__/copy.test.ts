import { COPY_FREE_WITH_PRICE, COPY_PRICE_REQUIRED, copyPriceRefusal } from "../copy";

describe("copyPriceRefusal", () => {
    const open = { orgMemberOnly: false };
    const membersOnly = { orgMemberOnly: true };

    it("accepts Free with no prices", () => {
        expect(copyPriceRefusal({ ...open, free: true, memberCents: null, nonMemberCents: null })).toBeNull();
    });

    it("refuses Free with a price", () => {
        expect(copyPriceRefusal({ ...open, free: true, memberCents: 1000, nonMemberCents: null })).toBe(COPY_FREE_WITH_PRICE);
        expect(copyPriceRefusal({ ...open, free: true, memberCents: null, nonMemberCents: 0 })).toBe(COPY_FREE_WITH_PRICE);
    });

    it("refuses a copy that is neither free nor priced", () => {
        expect(copyPriceRefusal({ ...open, free: undefined, memberCents: null, nonMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
        expect(copyPriceRefusal({ ...open, free: false, memberCents: null, nonMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
    });

    it("treats only a literal true as Free", () => {
        expect(copyPriceRefusal({ ...open, free: "true", memberCents: null, nonMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
    });

    it("needs both prices for a program open to non-members", () => {
        expect(copyPriceRefusal({ ...open, free: false, memberCents: 1000, nonMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
        expect(copyPriceRefusal({ ...open, free: false, memberCents: null, nonMemberCents: 2000 })).toBe(COPY_PRICE_REQUIRED);
        expect(copyPriceRefusal({ ...open, free: false, memberCents: 1000, nonMemberCents: 2000 })).toBeNull();
    });

    it("needs only the member price for a members-only program", () => {
        expect(copyPriceRefusal({ ...membersOnly, free: false, memberCents: 1000, nonMemberCents: null })).toBeNull();
        expect(copyPriceRefusal({ ...membersOnly, free: false, memberCents: null, nonMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
    });

    it("accepts a zero price as a price", () => {
        expect(copyPriceRefusal({ ...open, free: false, memberCents: 0, nonMemberCents: 0 })).toBeNull();
    });
});
