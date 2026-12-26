import type { DbClient } from "@/lib/db-client";
import type { ProcessStatus } from "@/lib/membership/lifecycle";
import { applicationMergeBlock } from "../applicationBlock";

const alone = { id: 2, household: { id: 20, orgMembership: {}, householdMembers: [{ id: 2 }] } };

function adviceFor(status: ProcessStatus, paidAt: Date | null) {
    const db = { orgMembershipProcess: { findFirst: async () => ({ id: 7, status, paidAt }) } };
    return applicationMergeBlock(db as unknown as DbClient, 10, alone);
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
});
