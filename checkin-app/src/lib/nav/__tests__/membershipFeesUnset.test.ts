import { membershipFeesUnset } from "@/lib/nav/todoCounts";

describe("membershipFeesUnset", () => {
    it("counts both fees when both are 0", () => {
        expect(membershipFeesUnset({ standardMembershipFeeCents: 0, volunteerMembershipFeeCents: 0 })).toBe(2);
    });

    it("counts both fees with no settings row", () => {
        expect(membershipFeesUnset(null)).toBe(2);
    });

    it("counts nothing when both are set", () => {
        expect(membershipFeesUnset({ standardMembershipFeeCents: 15000, volunteerMembershipFeeCents: 5000 })).toBe(0);
    });

    it("counts the volunteer fee alone when only the standard fee is set", () => {
        expect(membershipFeesUnset({ standardMembershipFeeCents: 15000, volunteerMembershipFeeCents: 0 })).toBe(1);
    });

    it("counts the standard fee alone when only the volunteer fee is set", () => {
        expect(membershipFeesUnset({ standardMembershipFeeCents: 0, volunteerMembershipFeeCents: 5000 })).toBe(1);
    });
});
