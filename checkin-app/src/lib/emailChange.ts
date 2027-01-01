import type { AuditActor } from "@/lib/auditActor";
import type { TxClient } from "@/lib/db-client";
import { canonicalizeEmail } from "@/lib/emailNormalize";
import { readdressUnsentEmails } from "@/lib/emailOutbox";
import { clearFlagOnNewAddress } from "@/lib/emailUndeliverable";
import { refuseLeavingNoLeadWithEmail } from "@/lib/household/leads";
import { TreehouseSignInError, refusesTreehouseSignIn } from "@/lib/household/treehouseAccount";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { normalizeEmail, storedEmail } from "@/lib/prismaEmailNormalize";

/** The Person columns an email change writes; empty when the edit sends no email. */
export type EmailColumns = { email?: string | null; emailUndeliverableAt?: null };

type EmailChangeOptions = {
    /** Who the removal of a mail alias on the new address is audited to, and why. */
    by: { actor: AuditActor; cause: string };
    /** Skips the Treehouse sign-in check when both addresses reach one inbox, as `canonicalizeEmail` decides. */
    sameInboxSkipsTreehouseCheck?: boolean;
};

/**
 * Saves an edit of `person` that may change their sign-in email, returning what `write` returns.
 * `person.email` is the address before the edit. `nextEmail` is the address sent: undefined leaves
 * it alone, null or blank clears it. `write` makes the edit's one person update and must include
 * the columns it is given. Throws HouseholdLeadEmailError when the household would be left with no
 * lead who has an email, then TreehouseSignInError. The caller holds the household's lock.
 */
export async function changeSignInEmail<T>(
    tx: TxClient,
    person: { id: number; householdId: number; email: string | null },
    nextEmail: string | null | undefined,
    { by, sameInboxSkipsTreehouseCheck = false }: EmailChangeOptions,
    write: (emailColumns: EmailColumns) => Promise<T>,
): Promise<T> {
    if (nextEmail === undefined) return write({});

    await refuseLeavingNoLeadWithEmail(tx, person.householdId, person.id, { email: nextEmail });

    const sameInbox = canonicalizeEmail(nextEmail ?? "") === canonicalizeEmail(person.email ?? "");
    if (!(sameInboxSkipsTreehouseCheck && sameInbox) && await refusesTreehouseSignIn(tx, person, nextEmail)) {
        throw new TreehouseSignInError();
    }

    if (nextEmail && normalizeEmail(nextEmail) !== normalizeEmail(person.email ?? "")) {
        await removeAliasesForSignInEmail(tx, nextEmail, by.actor, by.cause);
    }
    const written = await write({ email: storedEmail(nextEmail ?? ""), ...clearFlagOnNewAddress(person.email, nextEmail) });
    await readdressUnsentEmails(tx, person.email, nextEmail);
    return written;
}
