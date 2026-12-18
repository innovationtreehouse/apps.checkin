import { ServiceError, type StuckItem } from "@checkin/component-kit";
import type { TxClient } from "@/lib/db-client";
import { maskRecipient } from "@/lib/emailTransport";
import prisma from "@/lib/prisma";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";
import { UNDELIVERABLE_LIBRARY } from "@/lib/problemsLines";

/**
 * Addresses the mail provider reported as bounced or complained (`Person.emailUndeliverableAt`).
 * Nothing is sent to one (lib/emailTransport.ts) until a person corrects the address or clears
 * the flag from the Problems list.
 */

export { UNDELIVERABLE_LIBRARY };
export const UNDELIVERABLE_STEP = "undeliverable address";

/** Each person whose address is flagged, as an alert raised when the provider reported it; Mark address good clears the flag. */
export async function undeliverableAddressItems(): Promise<(StuckItem & { detail: string; alert: true })[]> {
    const people = await prisma.person.findMany({
        where: { emailUndeliverableAt: { not: null }, email: { not: null } },
        select: { id: true, name: true, email: true, emailUndeliverableAt: true },
        orderBy: { id: "asc" },
    });
    return people.flatMap((p) => {
        if (!p.emailUndeliverableAt || !p.email) return [];
        const who = p.name?.trim() || `Person #${p.id}`;
        return [{
            id: String(p.id),
            step: UNDELIVERABLE_STEP,
            href: null,
            failedAt: p.emailUndeliverableAt,
            alert: true as const,
            detail: `Email to ${who} (${maskRecipient(p.email)}) bounced or was marked as spam. Nothing is sent to it until the address is corrected; Mark address good clears the flag`,
        }];
    });
}

/** A flagged address has nothing to retry: correcting it or Mark address good is the fix. */
export async function retryUndeliverableAddress(): Promise<void> {
    throw new ServiceError(409, "A flagged address has nothing to retry; correct the address or mark it good");
}

/** Clears the flag the dismissed item was listed with, in the dismissal's transaction; a later report raises it again. */
export async function clearUndeliverableAddress(tx: TxClient, { id, step, failedAt }: { id: string; step: string; failedAt: Date }): Promise<void> {
    const personId = Number(id);
    if (step !== UNDELIVERABLE_STEP || !Number.isSafeInteger(personId)) return;
    await tx.person.updateMany({ where: { id: personId, emailUndeliverableAt: failedAt }, data: { emailUndeliverableAt: null } });
}

/** The write that clears the flag when an edit changes a person's address; nothing when the address stays the same. */
export function clearFlagOnNewAddress(prior: string | null | undefined, next: string | null | undefined): { emailUndeliverableAt?: null } {
    if (next === undefined) return {};
    return normalizeEmail(prior ?? "") === normalizeEmail(next ?? "") ? {} : { emailUndeliverableAt: null };
}
