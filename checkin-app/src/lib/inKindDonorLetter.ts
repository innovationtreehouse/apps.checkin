/**
 * The host side of a gift of goods' thank-you letter: fills the `donation.inKindThanks` template and
 * writes it to the email outbox under the key bulk-donation fixes. The letter names no value. Replies
 * go to the finance list; while that address is unset or bounced the header is left off, and the
 * general Reply-To applies. While the org's EIN is unset nothing is written and the letter is held.
 * The org's name is the one set on Settings → Email, or the org registry's while that is unset.
 */
import type { DonorLetter, DonorLetterMail } from "@checkin/bulk-donation";
import prisma from "@/lib/prisma";
import { getOrg } from "@/lib/components/host";
import { listTarget } from "@/lib/emailRecipients";
import { outboxStatesByKey, postKeyed } from "@/lib/emailOutbox";
import { writtenDate } from "@/lib/purchaseOutcomeMail";

/** The org's EIN and its name for donor letters, each null while unset. */
async function letterSettings(): Promise<{ ein: string | null; orgName: string | null }> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { taxIdNumber: true, donorLetterOrgName: true } });
    return { ein: settings?.taxIdNumber?.trim() || null, orgName: settings?.donorLetterOrgName?.trim() || null };
}

/** "2 × drill press, 1 × shop vacuum". */
export function goodsSentence(goods: DonorLetter["goods"]): string {
    return goods.map((g) => `${g.quantity} × ${g.description}`).join(", ");
}

function donorName(letter: DonorLetter): string {
    const person = `${letter.donorFirstName} ${letter.donorLastName}`;
    return letter.donorCompanyName ? `${person} (${letter.donorCompanyName})` : person;
}

/** Hands one letter to the outbox; "held" while the EIN is unset. Rejects when the row could not be written. */
export async function postDonorLetter(letter: DonorLetter, idempotencyKey: string): Promise<"handed_over" | "held"> {
    const { ein, orgName } = await letterSettings();
    if (!ein) return "held";
    const finance = await listTarget("finance");
    await postKeyed({
        key: "donation.inKindThanks",
        to: letter.to,
        ctx: {
            goods: goodsSentence(letter.goods),
            dateGiven: writtenDate(letter.dateGiven),
            orgName: orgName ?? (await getOrg()).name,
            taxIdNumber: ein,
            donorName: donorName(letter),
        },
        about: `for in-kind gift ${letter.source} ${letter.giftId}`,
        idempotencyKey,
        ...(finance.to ? { headers: { "Reply-To": finance.to } } : {}),
    });
    return "handed_over";
}

export const donorLetterMail: DonorLetterMail = {
    post: postDonorLetter,
    held: async () => (await letterSettings()).ein === null,
    states: (keys) => outboxStatesByKey(keys),
};
