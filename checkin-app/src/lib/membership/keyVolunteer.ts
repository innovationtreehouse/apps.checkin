import prisma from "@/lib/prisma";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { zohoSign } from "@/lib/membership/contract/zohoProvider";
import { signingMockActive } from "@/lib/membership/contract/signingTarget";
import { currentAgreementFileInPlace, KVA_FILENAME } from "@/lib/membership/contract/agreementDocument";
import { KVA_SIGN_FIELDS } from "@/lib/membership/contract/signFields";
import { ExternalError, pullSignatureStatus, signingUrlForProcess, type SigningDocument } from "@/lib/membership/external";
import { currentKvaVersion, findOpenKva } from "@/lib/membership/keyVolunteerProcess";

/**
 * The Key Volunteer Agreement's self-service signing. Granting and removing the
 * role is `setRoleFlag` (lib/roles.ts); adopting a version is agreementAdoption.ts.
 */

const KVA_DOCUMENT: SigningDocument = {
    agreement: "KEY_VOLUNTEER",
    filename: KVA_FILENAME,
    fieldSpecs: KVA_SIGN_FIELDS,
    title: "Key Volunteer Agreement",
    unavailableMessage: "The Key Volunteer Agreement isn't ready yet. Please check back soon.",
    returnTo: { signed: "/membership?kva=signed", declined: "/membership?kva=declined", later: "/membership" },
};

/** `KeyVolunteerSelfStatus` (keyVolunteerSyntheticClassifications.ts). */
export interface KeyVolunteerSelfStatus {
    personId: number;
    owesSignature: boolean;
    agreementVersion: number;
    requestStarted: boolean;
    documentConfigured: boolean;
}

/** True when signing can load the document: the Zoho mock needs none. */
export async function kvaDocumentConfigured(): Promise<boolean> {
    if (await signingMockActive()) return true;
    try {
        return await currentAgreementFileInPlace("KEY_VOLUNTEER");
    } catch (e) {
        logger.error(`Key Volunteer Agreement document check failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
    }
}

/** The caller's own agreement status. */
export async function getKeyVolunteerSelfStatus(personId: number): Promise<KeyVolunteerSelfStatus> {
    const open = await findOpenKva(prisma, personId);
    return {
        personId,
        owesSignature: open !== null,
        agreementVersion: open?.agreementVersion ?? (await currentKvaVersion(prisma)),
        requestStarted: !!open?.zohoEnvelopeId,
        documentConfigured: await kvaDocumentConfigured(),
    };
}

/** The embedded sign URL for the caller's own open agreement; the first call creates the Zoho request. */
export async function startKeyVolunteerSigning(personId: number): Promise<{ personId: number; signUrl: string }> {
    const user = await prisma.person.findUnique({ where: { id: personId }, select: { id: true, email: true, name: true } });
    if (!user) throw new ExternalError("not_found", "Your account was not found.");
    const open = await findOpenKva(prisma, personId);
    if (!open) throw new ExternalError("wrong_phase", "You have no Key Volunteer Agreement to sign.");
    return { personId, signUrl: await signingUrlForProcess(open, user, KVA_DOCUMENT) };
}

/** The return-from-signing pull: records the signature if Zoho has it, then reports status. */
export async function syncKeyVolunteerSignature(personId: number): Promise<KeyVolunteerSelfStatus> {
    const open = await findOpenKva(prisma, personId);
    if (open) await pullSignatureStatus(open, personId);
    return getKeyVolunteerSelfStatus(personId);
}

/**
 * Best-effort recall of Zoho requests the app no longer holds: their agreement
 * was archived or the request was cleared from it. A failed recall is logged and
 * left: nothing matches the request at the webhook, so a late signature changes nothing.
 */
export async function recallSigningRequests(requestIds: readonly string[]): Promise<void> {
    if (requestIds.length === 0 || !config.zohoAvailable()) return;
    try {
        const token = await zohoSign.getAccessToken();
        for (const requestId of requestIds) {
            try {
                await zohoSign.recallRequest(token, requestId);
            } catch (e) {
                logger.warn(`Recall of Zoho request ${requestId} failed: ${e instanceof Error ? e.message : String(e)}`);
            }
        }
    } catch (e) {
        logger.warn(`Zoho token for recalling ${requestIds.length} request(s) failed: ${e instanceof Error ? e.message : String(e)}`);
    }
}
