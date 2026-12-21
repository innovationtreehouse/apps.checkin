import prisma from "@/lib/prisma";
import { message, withTimeout, type ConfigCheck } from "@/lib/configHealth";
import type { Prisma } from "@/generated/prisma/client";
import { leadMembersWhere } from "@/lib/household/leads";

/** At least one member, none of them a lead. A household with no members has nobody to promote. */
export const LEADLESS_HOUSEHOLD_WHERE: Prisma.HouseholdWhereInput = {
    householdMembers: { some: {}, none: leadMembersWhere() },
};

const ID = "households-without-lead";
const LABEL = "Households with members but no lead";

/** The System Status row counting households that have members but no lead. Counts only. */
export async function brokenHouseholdsCheck(): Promise<ConfigCheck> {
    try {
        const n = await withTimeout(prisma.household.count({ where: LEADLESS_HOUSEHOLD_WHERE }), "The no-lead household count");
        const counts = `${n} household${n === 1 ? "" : "s"}`;
        return n === 0
            ? { id: ID, label: LABEL, ok: true, detail: counts }
            : { id: ID, label: LABEL, ok: false, detail: counts };
    } catch (err) {
        return { id: ID, label: LABEL, ok: false, detail: `Could not count them: ${message(err)}.` };
    }
}
