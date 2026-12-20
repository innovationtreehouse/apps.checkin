import type { EmergencyContactWarning } from "@/lib/emergencyContacts/service";

export type BoardContactWarningFields = Pick<EmergencyContactWarning, "code" | "hasValidContact" | "conflictedContactIds">;

/** The Board's reading of a contact-conflict warning: about the household, not addressed to its lead. */
export function boardContactWarning({ hasValidContact, conflictedContactIds }: BoardContactWarningFields): string {
    const flagged = conflictedContactIds.length === 1
        ? "An emergency contact of this household is now a member and was marked invalid."
        : `${conflictedContactIds.length} emergency contacts of this household are now members and were marked invalid.`;
    return hasValidContact ? flagged : `${flagged} The household has no valid emergency contact left; the lead should add one.`;
}
