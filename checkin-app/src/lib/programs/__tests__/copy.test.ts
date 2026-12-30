import { PROGRAM_FREE_WITH_PRICE, PROGRAM_PRICE_REQUIRED, programPriceRefusal } from "../copy";

describe("programPriceRefusal", () => {
    const open = { orgMemberOnly: false };
    const membersOnly = { orgMemberOnly: true };

    it("accepts Free with no prices", () => {
        expect(programPriceRefusal({ ...open, free: true, orgMemberCents: null, nonOrgMemberCents: null })).toBeNull();
    });

    it("refuses Free with a price", () => {
        expect(programPriceRefusal({ ...open, free: true, orgMemberCents: 1000, nonOrgMemberCents: null })).toBe(PROGRAM_FREE_WITH_PRICE);
        expect(programPriceRefusal({ ...open, free: true, orgMemberCents: null, nonOrgMemberCents: 0 })).toBe(PROGRAM_FREE_WITH_PRICE);
    });

    it("refuses a program that is neither free nor priced", () => {
        expect(programPriceRefusal({ ...open, free: undefined, orgMemberCents: null, nonOrgMemberCents: null })).toBe(PROGRAM_PRICE_REQUIRED);
        expect(programPriceRefusal({ ...open, free: false, orgMemberCents: null, nonOrgMemberCents: null })).toBe(PROGRAM_PRICE_REQUIRED);
    });

    it("treats only a literal true as Free", () => {
        expect(programPriceRefusal({ ...open, free: "true", orgMemberCents: null, nonOrgMemberCents: null })).toBe(PROGRAM_PRICE_REQUIRED);
    });

    it("needs both prices for a program open to non-members", () => {
        expect(programPriceRefusal({ ...open, free: false, orgMemberCents: 1000, nonOrgMemberCents: null })).toBe(PROGRAM_PRICE_REQUIRED);
        expect(programPriceRefusal({ ...open, free: false, orgMemberCents: null, nonOrgMemberCents: 2000 })).toBe(PROGRAM_PRICE_REQUIRED);
        expect(programPriceRefusal({ ...open, free: false, orgMemberCents: 1000, nonOrgMemberCents: 2000 })).toBeNull();
    });

    it("needs only the member price for a members-only program", () => {
        expect(programPriceRefusal({ ...membersOnly, free: false, orgMemberCents: 1000, nonOrgMemberCents: null })).toBeNull();
        expect(programPriceRefusal({ ...membersOnly, free: false, orgMemberCents: null, nonOrgMemberCents: null })).toBe(PROGRAM_PRICE_REQUIRED);
    });

    it("accepts a zero price as a price", () => {
        expect(programPriceRefusal({ ...open, free: false, orgMemberCents: 0, nonOrgMemberCents: 0 })).toBeNull();
    });
});
