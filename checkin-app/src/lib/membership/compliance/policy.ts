import type { DbClient } from "@/lib/db-client";
import { isRecheckPolicySet } from "@/lib/membership/bgRecheckPolicy";
import { liveMembershipYear } from "@/lib/membership/renewal";

/**
 * The Board's check policy as the compliance report reads it on `today`, the org's
 * calendar day. `checkPolicySet` is true when both a recheck window and a
 * membership-year boundary are set; the check lists run only then.
 */
export type CompliancePolicy = { today: Date } & (
    | { checkPolicySet: true; boundary: Date; bgRecheckMonths: number; liveYear: number }
    | { checkPolicySet: false; boundary: Date | null; bgRecheckMonths: number | null; liveYear: number | null }
);

export async function loadCompliancePolicy(db: DbClient, today: Date): Promise<CompliancePolicy> {
    const settings = await db.boardSettings.findUnique({
        where: { id: 1 },
        select: { orgMembershipYearBoundary: true, bgRecheckMonths: true },
    });
    const boundary = settings?.orgMembershipYearBoundary ?? null;
    const bgRecheckMonths = settings?.bgRecheckMonths ?? null;
    const liveYear = liveMembershipYear(boundary, today);
    if (isRecheckPolicySet(bgRecheckMonths) && boundary && liveYear !== null) {
        return { today, checkPolicySet: true, boundary, bgRecheckMonths, liveYear };
    }
    return { today, checkPolicySet: false, boundary, bgRecheckMonths, liveYear };
}
