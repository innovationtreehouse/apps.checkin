import prisma from "@/lib/prisma";
import { message, withTimeout, type ConfigCheck } from "@/lib/configHealth";
import { leadMembersWhere } from "@/lib/household/leads";
import { NO_AGE_ON_FILE } from "@/lib/programAge";

const ID = "people-without-age";
const LABEL = "People with no birth date and no over-25";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The System Status row counting people with no age on file, split into leads and non-leads, and their households. Counts only. */
export async function noAgeCheck(): Promise<ConfigCheck> {
    try {
        const [leads, nonLeads, households] = await withTimeout(Promise.all([
            prisma.person.count({ where: { ...NO_AGE_ON_FILE, ...leadMembersWhere() } }),
            prisma.person.count({ where: { ...NO_AGE_ON_FILE, isHouseholdLead: false } }),
            prisma.household.count({ where: { householdMembers: { some: NO_AGE_ON_FILE } } }),
        ]), "The no-age count");
        const counts = `${plural(leads, "household lead")} and ${plural(nonLeads, "non-lead")}, in ${plural(households, "household")}`;
        const ok = leads + nonLeads === 0;
        return { id: ID, label: LABEL, ok, detail: ok ? counts : `${counts}. Each is asked at their own or their lead's next sign-in.` };
    } catch (err) {
        return { id: ID, label: LABEL, ok: false, detail: `Could not count them: ${message(err)}.` };
    }
}
