import { boardContactWarning } from "../boardContactWarning";

const CODE = "EMERGENCY_CONTACT_CONFLICT" as const;

describe("boardContactWarning", () => {
    it("says the contact was marked invalid when the household keeps a valid contact", () => {
        expect(boardContactWarning({ code: CODE, hasValidContact: true, conflictedContactIds: [9] }))
            .toBe("An emergency contact of this household is now a member and was marked invalid.");
    });

    it("adds that the lead should add a contact when none valid is left", () => {
        expect(boardContactWarning({ code: CODE, hasValidContact: false, conflictedContactIds: [9] }))
            .toBe("An emergency contact of this household is now a member and was marked invalid. The household has no valid emergency contact left; the lead should add one.");
    });

    it("counts several flagged contacts", () => {
        expect(boardContactWarning({ code: CODE, hasValidContact: true, conflictedContactIds: [9, 10] }))
            .toBe("2 emergency contacts of this household are now members and were marked invalid.");
    });

    it("never says \"your\"", () => {
        expect(boardContactWarning({ code: CODE, hasValidContact: false, conflictedContactIds: [9] })).not.toMatch(/\byour\b/i);
    });
});
