import { canonicalizeEmail } from "@/lib/emailNormalize";
import { isBadEmailChange } from "@/lib/household/emailInUse";
import { over25Refusal } from "@/lib/person/adultDob";
import { type EmailLockFields, holdsEmailGrant } from "@/lib/person/emailLock";
import { type AgeFacts, isYouthPerson } from "@/lib/programAge";

export type RecordEditRefusal = { reason: "youth_read_only" } | { reason: "declaration"; message: string };

/** Why a household member's record may not be edited, or null when it may: a youth's own record is read-only, and some ages on file rule out an over-25 declaration. */
export function recordEditRefusal(
    edit: { ownRecord: boolean; dob: Date | string | null | undefined; over25: boolean | undefined },
    onFile: AgeFacts,
    today: Date,
): RecordEditRefusal | null {
    if (edit.ownRecord && isYouthPerson(onFile, today)) return { reason: "youth_read_only" };
    const message = over25Refusal(edit.dob, edit.over25, onFile, today);
    return message ? { reason: "declaration", message } : null;
}

export type EmailEditRefusal = "sign_in_linked" | "bad_email" | "grant_held";

/** Why a household member's email may not be saved as sent, or what the save needs to know about it. `undefined` is an email not sent. */
export function memberEmailEdit(
    email: unknown,
    person: EmailLockFields & { email: string | null },
): EmailEditRefusal | { holdsGrant: boolean; emailChanged: boolean } {
    // A linked sign-in's email is its sign-in address; only the board changes it.
    if (email !== undefined && person._count.accounts > 0) return "sign_in_linked";
    if (isBadEmailChange(email, person.email)) return "bad_email";

    const sent = typeof email === "string" ? email : "";
    const sameInbox = canonicalizeEmail(sent) === canonicalizeEmail(person.email ?? "");
    // The email is the sign-in key, so a member holding board-granted authority keeps the
    // address the board granted it to. The form resends it on every save, so an equivalent passes.
    const holdsGrant = holdsEmailGrant(person);
    if (holdsGrant && email !== undefined && !sameInbox) return "grant_held";
    return { holdsGrant, emailChanged: sent !== "" && !sameInbox };
}
