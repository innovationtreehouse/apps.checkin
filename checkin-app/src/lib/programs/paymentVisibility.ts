import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { isKnownAdult } from "@/lib/programAge";
import { payerRefusal } from "@/lib/programs/rules/payerRefusal";

/** `paysOwnPlace`: whether they may pay for a place of their own, as every lead here may. */
export type PaymentViewer = { householdId: number; isLead: boolean; paysOwnPlace: boolean };

/**
 * Who a non-staff viewer is to payment status (paid / not paid yet), or null when they
 * see none. A known adult sees whether their own place is paid; a household lead who is a
 * known adult sees it for the whole household ({@link seesHouseholdPaymentStatus}). A
 * youth or an unknown age sees none, and no family ever sees another household's.
 *
 * Read from the DB, not the session claims: a lead change must take effect before
 * the session re-syncs.
 */
export async function householdPaymentViewer(personId: number): Promise<PaymentViewer | null> {
    const person = await prisma.person.findFirst({
        where: { id: personId },
        select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, householdId: true, isHouseholdLead: true },
    });
    if (!person) return null;
    const today = await orgToday();
    if (!isKnownAdult(person, today)) return null;
    return {
        householdId: person.householdId,
        isLead: person.isHouseholdLead,
        paysOwnPlace: payerRefusal({ isLead: person.isHouseholdLead, payer: person, ownPlaceOnly: true, today }) === null,
    };
}

/** Whether the viewer sees every household member's payment status, not only their own. */
export function seesHouseholdPaymentStatus(viewer: PaymentViewer | null): viewer is PaymentViewer & { isLead: true } {
    return viewer?.isLead === true;
}
