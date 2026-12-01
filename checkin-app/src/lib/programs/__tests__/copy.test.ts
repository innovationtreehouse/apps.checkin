import { COPY_FREE_WITH_PRICE, COPY_PRICE_REQUIRED, copyPriceRefusal } from "../copy";

describe("copyPriceRefusal", () => {
    const open = { orgMemberOnly: false };
    const membersOnly = { orgMemberOnly: true };

    it("accepts Free with no prices", () => {
        expect(copyPriceRefusal({ ...open, free: true, orgMemberCents: null, nonOrgMemberCents: null })).toBeNull();
    });

    it("refuses Free with a price", () => {
        expect(copyPriceRefusal({ ...open, free: true, orgMemberCents: 1000, nonOrgMemberCents: null })).toBe(COPY_FREE_WITH_PRICE);
        expect(copyPriceRefusal({ ...open, free: true, orgMemberCents: null, nonOrgMemberCents: 0 })).toBe(COPY_FREE_WITH_PRICE);
    });

    it("refuses a copy that is neither free nor priced", () => {
        expect(copyPriceRefusal({ ...open, free: undefined, orgMemberCents: null, nonOrgMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
        expect(copyPriceRefusal({ ...open, free: false, orgMemberCents: null, nonOrgMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
    });

    it("treats only a literal true as Free", () => {
        expect(copyPriceRefusal({ ...open, free: "true", orgMemberCents: null, nonOrgMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
    });

    it("needs both prices for a program open to non-members", () => {
        expect(copyPriceRefusal({ ...open, free: false, orgMemberCents: 1000, nonOrgMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
        expect(copyPriceRefusal({ ...open, free: false, orgMemberCents: null, nonOrgMemberCents: 2000 })).toBe(COPY_PRICE_REQUIRED);
        expect(copyPriceRefusal({ ...open, free: false, orgMemberCents: 1000, nonOrgMemberCents: 2000 })).toBeNull();
    });

    it("needs only the member price for a members-only program", () => {
        expect(copyPriceRefusal({ ...membersOnly, free: false, orgMemberCents: 1000, nonOrgMemberCents: null })).toBeNull();
        expect(copyPriceRefusal({ ...membersOnly, free: false, orgMemberCents: null, nonOrgMemberCents: null })).toBe(COPY_PRICE_REQUIRED);
    });

    it("accepts a zero price as a price", () => {
        expect(copyPriceRefusal({ ...open, free: false, orgMemberCents: 0, nonOrgMemberCents: 0 })).toBeNull();
    });
});
