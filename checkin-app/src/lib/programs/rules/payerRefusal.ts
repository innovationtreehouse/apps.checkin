import { type AgeFacts, ageBand, isKnownAdult } from "@/lib/programAge";
import { calculateAge } from "@/lib/time";

export const ONLY_LEAD_PAYS = "Only a household lead can pay for the household.";
export const LEAD_PAYS_YOUR_PLACE = "A household lead must pay for your place.";

/** The youngest a person who isn't a household lead pays for their own place. */
const OWN_PLACE_PAYER_MIN_AGE = 25;

/**
 * Why this person can't pay for a checkout, or null when they can. A household lead who
 * is a known adult pays for anyone in the household. Anyone else pays only for their own
 * place, once known to be 25 or older; `ownPlaceOnly` says the checkout holds nothing else.
 */
export function payerRefusal({ isLead, payer, ownPlaceOnly, today }: {
    isLead: boolean;
    payer: AgeFacts;
    ownPlaceOnly: boolean;
    today: Date;
}): string | null {
    const adult = isKnownAdult(payer, today);
    if (isLead) {
        if (adult) return null;
        return ageBand(payer, today) === "youth"
            ? "A household lead under 18 can't enroll a participant."
            : "Add your date of birth (or confirm you are over 25) before enrolling someone.";
    }
    if (!ownPlaceOnly || !adult) return ONLY_LEAD_PAYS;
    // A date of birth outranks the "over 25" declaration, as in isKnownAdult.
    const oldEnough = payer.dateOfBirth
        ? calculateAge(payer.dateOfBirth, today) >= OWN_PLACE_PAYER_MIN_AGE
        : !!payer.isDeclaredAdult;
    return oldEnough ? null : LEAD_PAYS_YOUR_PLACE;
}
