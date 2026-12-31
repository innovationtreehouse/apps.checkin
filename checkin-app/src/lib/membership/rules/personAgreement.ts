import { isAdultAsOf, isMinorAsOf } from "@/lib/household/secondLead";
import type { HouseholdStatus } from "@/lib/membership/householdStatus";
import type { AgeFacts } from "@/lib/programAge";

/** What decides whether a person signs their own membership agreement. */
type AgreementPerson = AgeFacts & {
    isHouseholdLead: boolean;
    household: { orgMembership: { status: HouseholdStatus } | null };
};

/**
 * Whether this person signs their own membership agreement on `today`, an org calendar
 * day. A lead never does: they sign the household's. The automatic rule asks a known
 * adult in a member household; `manual`, the Board's open, asks anyone not a known minor.
 */
export function owesAgreement(person: AgreementPerson | null, today: Date, manual: boolean): boolean {
    if (!person || person.isHouseholdLead) return false;
    if (manual) return !isMinorAsOf(person, today);
    return isAdultAsOf(person, today) && person.household.orgMembership?.status === "ACTIVE";
}
