import type { DbClient } from "@/lib/db-client";
import type { ProcessStatus } from "@/lib/membership/lifecycle";
import { applicationMergeBlock } from "../applicationBlock";
import type { LeadGap } from "../guard";

const alone = { id: 2, household: { id: 20, orgMembership: {}, householdMembers: [{ id: 2 }] } };

function adviceFor(status: ProcessStatus, paidAt: Date | null, keepGap: LeadGap | null = null) {
    const db = { orgMembershipProcess: { findFirst: async () => ({ id: 7, status, paidAt }) } };
    return applicationMergeBlock(db as unknown as DbClient, 10, alone, keepGap);
}

describe("applicationMergeBlock advice", () => {
    it.each<ProcessStatus>(["INTAKE", "PENDING_EXTERNAL_ACTION", "PENDING_BG_REVIEW", "PENDING_PAYMENT", "PENDING_RENEWAL", "RENEWAL_PENDING_BG"])(
        "offers closing or swapping for an unpaid %s application, and only swapping once it is paid", async (status) => {
            expect(await adviceFor(status, null)).toContain("Close it on the Applications page first, or swap which record is kept");
            const paid = await adviceFor(status, new Date());
            expect(paid).toContain("can't be closed. Swap which record is kept");
            expect(paid).not.toContain("Close it");
        },
    );

    it.each<ProcessStatus>(["BLOCKED", "PENDING_BG_CLEARANCE", "PENDING_REFUND"])("offers only swapping for a %s application, which can't be closed", async (status) => {
        const advice = await adviceFor(status, null);
        expect(advice).toContain("can't be closed. Swap which record is kept");
        expect(advice).not.toContain("Close it");
    });

    it("fills the kept record's household's need for a lead before the swap", async () => {
        const fix = "ake another adult a lead of the kept record's household from the People page, swap which record is kept, then merge.";
        expect(await adviceFor("INTAKE", null, "NO_OTHER_LEAD")).toContain(`Close it on the Applications page first, or m${fix}`);
        expect(await adviceFor("BLOCKED", null, "NO_OTHER_LEAD")).toContain(`it can't be closed. M${fix}`);
    });
});
