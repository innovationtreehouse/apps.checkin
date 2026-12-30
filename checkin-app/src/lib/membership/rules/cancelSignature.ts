import type { AgreementSignatureSource } from "@/generated/prisma/client";
import type { HouseholdStatus } from "@/lib/membership/householdStatus";
import { SIGNATURE_CANCEL_RETURNS, type ProcessKind, type ProcessStatus } from "@/lib/membership/lifecycle";

/** What decides whether the Board may cancel the signature on an agreement. */
export type SignedAgreement = {
    kind: ProcessKind;
    status: ProcessStatus;
    contractSignedAt: Date | null;
    paidAt: Date | null;
    signatureSource: AgreementSignatureSource | null;
};

/**
 * Why the Board can't cancel this signature, or null when it can: only one it recorded
 * by hand, on a household's open application, before the household pays.
 */
export function cancelSignatureRefusal(agreement: SignedAgreement, household: HouseholdStatus | null): string | null {
    // A re-sign is only ever asked of a household that is already a member.
    if (agreement.kind === "MEMBERSHIP_RESIGN") return "This household has already paid for its membership, so its signature can't be cancelled.";
    if (agreement.kind !== "INITIAL" && agreement.kind !== "RENEWAL") return "Only a household's membership agreement signature can be cancelled.";
    if (household === "DENIED") return "This household has been denied membership, so its signature can't be cancelled.";
    if (agreement.paidAt || agreement.status === "ACTIVE") return "This household has already paid, so its signature can't be cancelled.";
    if (agreement.status === "ARCHIVED") return "This application is closed. Reopen it before cancelling its signature.";
    if (!agreement.contractSignedAt) return "This agreement isn't signed.";
    if (agreement.signatureSource !== "BOARD_RECORDED") return "Only a signature the Board recorded by hand can be cancelled.";
    return null;
}

/** The step an application holds once its signature is cancelled. */
export function stepWithoutSignature(status: ProcessStatus): ProcessStatus {
    return (SIGNATURE_CANCEL_RETURNS as readonly ProcessStatus[]).includes(status) ? "PENDING_EXTERNAL_ACTION" : status;
}
