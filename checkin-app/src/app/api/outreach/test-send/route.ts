import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { sendTemplateTest } from "@/lib/email-templates/send";
import { REGISTRY } from "@/lib/email-templates/registry";
import { EMAIL_TEXT_MAX_LEN } from "@/lib/email-templates/textLimit";
import { findUnknownTokens } from "@/lib/email-templates/tokens";
import { outreachCtx, OUTREACH_KEY, resolveBoundary, BoundaryNotSetError, type EmailType } from "@/lib/outreach/render";
import type { BusinessRole } from "@/types/auth";

export const dynamic = "force-dynamic";

const ROLES: BusinessRole[] = ["isBoardMember", "isSysadmin"];
const SAMPLE_NAME = "Jordan Rivera";

/**
 * POST /api/outreach/test-send — renders whatever template is currently in the editor
 * (the body carries the live text, not a saved read) and sends it to the caller's own
 * address, with sample name "Jordan Rivera" and the real next boundary. A blank field
 * sends that campaign's default; `emailType` defaults to "opening".
 */
export const POST = withAuth({ roles: ROLES }, async (req, auth) => {
    const to = auth.user.email;
    if (!to) return apiError("Your account has no email on file.", 400);

    let input: unknown;
    try {
        input = await req.json();
    } catch {
        return apiError("Invalid JSON", 400);
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) return apiError("Invalid JSON", 400);
    const body = input as { emailType?: unknown; subject?: unknown; body?: unknown };
    const emailType: EmailType = body.emailType === "reminder" ? "reminder" : "opening";
    const key = OUTREACH_KEY[emailType];
    const draft = { subject: "", body: "" };
    for (const field of ["subject", "body"] as const) {
        const value = body[field] ?? "";
        if (typeof value !== "string") return apiError(`${field} must be a string`, 400);
        draft[field] = value;
        if (draft[field].length > EMAIL_TEXT_MAX_LEN) return apiError(`${field} must be ${EMAIL_TEXT_MAX_LEN} characters or fewer`, 400);
    }
    const tokens = REGISTRY[key].allowedTokens;
    const unknown = [...findUnknownTokens(draft.subject, tokens), ...findUnknownTokens(draft.body, tokens)];
    if (unknown.length) return apiError(`Unknown token {{${unknown[0]}}}`, 400);

    let boundary;
    try {
        boundary = await resolveBoundary(new Date());
    } catch (e) {
        if (e instanceof BoundaryNotSetError) return apiError(e.message, 400);
        throw e;
    }

    await sendTemplateTest(key, to, draft, outreachCtx(SAMPLE_NAME, boundary));

    return NextResponse.json({ success: true });
});
