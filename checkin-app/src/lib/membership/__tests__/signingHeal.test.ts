import { auditedCloseReason } from "@/lib/membership/signingHeal";

const close = (reason: string | null, actorSystem: string | null = null) => ({ reason, actorSystem });

describe("auditedCloseReason", () => {
    it("reads each recorded reason as the signing table's backfill does", () => {
        expect(auditedCloseReason(close("Key Volunteer role removed"))).toBe("RECALL");
        expect(auditedCloseReason(close("Household application 42 signed"))).toBe("SUPERSEDED");
        expect(auditedCloseReason(close("Version 3 adopted with minimum 3"))).toBe("SUPERSEDED");
        expect(auditedCloseReason(close("Membership minimum changed to 4"))).toBe("SUPERSEDED");
        expect(auditedCloseReason(close("duplicate Key Volunteer agreement resolved by participant merge"))).toBe("MERGE");
        expect(auditedCloseReason(close(null, "system:person-agreement-close-on-lead"))).toBe("LEAD");
        expect(auditedCloseReason(close("closed unsigned at the end of 2026"))).toBe("YEAR_ENDED");
    });

    it("files a close with no audit row, no reason or an unknown reason as the Board's", () => {
        expect(auditedCloseReason(null)).toBe("BOARD");
        expect(auditedCloseReason(close(null))).toBe("BOARD");
        expect(auditedCloseReason(close("Household application signed late"))).toBe("BOARD");
    });
});
