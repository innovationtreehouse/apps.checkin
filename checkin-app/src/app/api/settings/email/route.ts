import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import type { BoardSettings, Prisma } from "@/generated/prisma/client";
import { apiError } from "@/lib/api-response";
import { BOARD_SETTINGS_DEFAULTS } from "@/lib/boardSettings";
import { isValidEmailHeader, parseEmailHeaderList } from "@/lib/emailHeader";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { handler } from "@/security/handler";
import { personActor, recordAudit } from "@/lib/auditActor";
import { unknownTokenError, writeTemplateFields, type FieldTargets } from "@/lib/email-templates/settingsFields";
import { EMAIL_TEXT_MAX_LEN } from "@/lib/email-templates/textLimit";
import { clearedBounces, isListAddressField } from "@/lib/emailRecipients";
import { normalizeTaxIdNumber } from "@/lib/taxIdNumber";
import { DONOR_LETTER_ORG_NAME_MAX_LEN, normalizeDonorLetterOrgName } from "@/lib/donorLetterOrgName";

export const dynamic = "force-dynamic";

const SELECT = {
    emailFromAddress: true,
    emailReplyToAddress: true,
    financeAlertEmailAddress: true,
    boardEmailAddress: true,
    sysadminEmailAddress: true,
    bgReviewerEmailAddress: true,
    financeContactEmail: true,
    taxIdNumber: true,
    donorLetterOrgName: true,
    financeAlertEmailBouncedAt: true,
    boardEmailBouncedAt: true,
    sysadminEmailBouncedAt: true,
    bgReviewerEmailBouncedAt: true,
} as const;

const ADDRESS_FIELDS = ["financeAlertEmailAddress", "boardEmailAddress", "sysadminEmailAddress", "bgReviewerEmailAddress", "financeContactEmail"] as const;

const ACK_FIELDS = ["scholarshipAckSubject", "scholarshipAckMembershipBody", "scholarshipAckProgramBody"] as const;
type AckField = (typeof ACK_FIELDS)[number];
const ACK_TARGETS: FieldTargets<AckField> = {
    scholarshipAckSubject: [
        { key: "scholarship.ackMembership", part: "subject" },
        { key: "scholarship.ackProgram", part: "subject" },
        { key: "scholarship.ackProgramHoldFailed", part: "subject" },
    ],
    scholarshipAckMembershipBody: [{ key: "scholarship.ackMembership", part: "body" }],
    scholarshipAckProgramBody: [{ key: "scholarship.ackProgram", part: "body" }],
};

type EmailSettings = Pick<BoardSettings, keyof typeof SELECT>;

function defaultSettings(): EmailSettings {
    const {
        emailFromAddress, emailReplyToAddress, financeAlertEmailAddress, boardEmailAddress, sysadminEmailAddress, bgReviewerEmailAddress,
        financeContactEmail, taxIdNumber, donorLetterOrgName, financeAlertEmailBouncedAt, boardEmailBouncedAt, sysadminEmailBouncedAt, bgReviewerEmailBouncedAt,
    } = BOARD_SETTINGS_DEFAULTS;
    return {
        emailFromAddress, emailReplyToAddress, financeAlertEmailAddress, boardEmailAddress, sysadminEmailAddress, bgReviewerEmailAddress,
        financeContactEmail, taxIdNumber, donorLetterOrgName, financeAlertEmailBouncedAt, boardEmailBouncedAt, sysadminEmailBouncedAt, bgReviewerEmailBouncedAt,
    };
}

async function readSettings(): Promise<EmailSettings> {
    return (await prisma.boardSettings.findUnique({ where: { id: 1 }, select: SELECT })) ?? defaultSettings();
}

/** GET /api/settings/email — outbound-email sender identity (BoardSettings singleton).
 *  Registry-governed: admission anyRole sysadmin/board; envelope 'settings'.
 *  The narrow SELECT stays as defense in depth. The page reads the ACK copy from
 *  GET /api/settings/templates. */
export const GET = handler('GET /api/settings/email', async () => {
    return { BoardSettings: await readSettings() };
});

/**
 * PUT /api/settings/email — set the Resend From override, Reply-To, the finance alert, Board, sysadmin and
 * background-check reviewer group addresses, the finance contact address, and the scholarship ACK subject/bodies (saved to their
 * `EmailTemplate` rows; the subject is all three ACK rows').
 * Body may include emailFromAddress, emailReplyToAddress,
 * financeAlertEmailAddress, boardEmailAddress, sysadminEmailAddress, bgReviewerEmailAddress,
 * financeContactEmail, taxIdNumber, donorLetterOrgName (string|null), scholarshipAckSubject, scholarshipAckMembershipBody, and
 * scholarshipAckProgramBody. emailFromAddress is a single address shape (bare or
 * `Name <addr@domain>`). emailReplyToAddress may be a
 * comma-separated list of one or more addresses, each in that same shape (e.g.
 * "info@example.org, ops@example.org") — replies can fan out to more than one inbox.
 * The five group and contact addresses are each one bare address. taxIdNumber is the org's EIN,
 * nine digits stored as `NN-NNNNNNN`; no donor letter is sent while it is unset. donorLetterOrgName is
 * the organization's name in that letter and on program store items; while it is unset both state
 * Org.name. The ACK
 * subject/bodies are plain text (HTML-escaped when sent, not interpreted as markup) capped at
 * EMAIL_TEXT_MAX_LEN chars. A malformed value rejects the whole update (400) so the
 * previous value survives. Blank/empty clears back to null (env default From; no
 * Reply-To; default ACK copy). The From must be on a Resend-verified domain to
 * actually deliver. Changing a list address clears its bounced mark; `sendAgain`, a list of
 * list address field names, clears theirs for an address a person confirms is fixed.
 */
export const PUT = withAuth({ roles: ["isSysadmin", "isBoardMember"] }, async (req, auth) => {
    let body: {
        emailFromAddress?: string | null;
        emailReplyToAddress?: string | null;
        financeAlertEmailAddress?: string | null;
        boardEmailAddress?: string | null;
        sysadminEmailAddress?: string | null;
        bgReviewerEmailAddress?: string | null;
        financeContactEmail?: string | null;
        taxIdNumber?: string | null;
        donorLetterOrgName?: string | null;
        scholarshipAckSubject?: string | null;
        scholarshipAckMembershipBody?: string | null;
        scholarshipAckProgramBody?: string | null;
        sendAgain?: unknown;
    };
    try {
        body = await req.json();
    } catch {
        return apiError("Invalid JSON", 400);
    }

    const data: Pick<
        Prisma.BoardSettingsUncheckedCreateInput,
        "emailFromAddress" | "emailReplyToAddress" | (typeof ADDRESS_FIELDS)[number] | "taxIdNumber" | "donorLetterOrgName"
    > = {};
    if (body.emailFromAddress !== undefined) {
        const from = body.emailFromAddress?.trim();
        if (from && !isValidEmailHeader(from)) return apiError("emailFromAddress must be an email address or \"Name <addr@domain>\"", 400);
        data.emailFromAddress = from || null;
    }
    if (body.emailReplyToAddress !== undefined) {
        const replyTo = body.emailReplyToAddress?.trim();
        if (replyTo && !parseEmailHeaderList(replyTo)) {
            return apiError("emailReplyToAddress must be a comma-separated list of email addresses (each an address or \"Name <addr@domain>\")", 400);
        }
        data.emailReplyToAddress = replyTo || null;
    }
    for (const field of ADDRESS_FIELDS) {
        if (body[field] === undefined) continue;
        const v = body[field]?.trim();
        if (v && !isValidEmail(v)) return apiError(`${field} must be an email address`, 400);
        data[field] = v || null;
    }
    if (body.taxIdNumber !== undefined) {
        const raw = body.taxIdNumber?.trim();
        const ein = raw ? normalizeTaxIdNumber(raw) : null;
        if (raw && !ein) return apiError("taxIdNumber must be nine digits, as NN-NNNNNNN", 400);
        data.taxIdNumber = ein;
    }
    if (body.donorLetterOrgName !== undefined) {
        const orgName = normalizeDonorLetterOrgName(body.donorLetterOrgName);
        if (orgName && orgName.length > DONOR_LETTER_ORG_NAME_MAX_LEN) {
            return apiError(`donorLetterOrgName must be ${DONOR_LETTER_ORG_NAME_MAX_LEN} characters or fewer`, 400);
        }
        data.donorLetterOrgName = orgName;
    }
    const ack: Partial<Record<AckField, string | null>> = {};
    for (const field of ACK_FIELDS) {
        if (body[field] === undefined) continue;
        const v = body[field]?.trim();
        if (v && v.length > EMAIL_TEXT_MAX_LEN) return apiError(`${field} must be ${EMAIL_TEXT_MAX_LEN} characters or fewer`, 400);
        ack[field] = v || null;
    }

    const sendAgain = body.sendAgain ?? [];
    if (!Array.isArray(sendAgain) || !sendAgain.every((f) => typeof f === "string" && isListAddressField(f))) {
        return apiError("sendAgain must be a list of role list address field names", 400);
    }

    const tokenError = unknownTokenError(ACK_TARGETS, ack);
    if (tokenError) return apiError(tokenError, 400);

    await prisma.$transaction(async (tx) => {
        const prior = await tx.boardSettings.findUnique({ where: { id: 1 }, select: SELECT });
        const changed = ADDRESS_FIELDS.filter((f) => f in data && (data[f] ?? "").toLowerCase() !== (prior?.[f]?.trim() ?? "").toLowerCase());
        const update = { ...data, ...clearedBounces([...changed, ...sendAgain]) };
        await tx.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...update }, update, select: SELECT });
        await writeTemplateFields(tx, ACK_TARGETS, ack, auth.user.id);
        await recordAudit(tx, personActor(auth.user.id), {
            action: "EDIT",
            tableName: "BoardSettings",
            affectedEntityId: 1,
            newData: { ...update, ...ack },
        });
    });
    const settings = await readSettings();

    return NextResponse.json({ settings });
});
