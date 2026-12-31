import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import prisma from "@/lib/prisma";
import { householdLeadsWhere, leadMembersWhere } from "@/lib/household/leads";
import { runPaced } from "@/lib/email";
import { sendTemplated } from "@/lib/email-templates/send";
import type { TemplateCtx, TemplateKey } from "@/lib/email-templates/registry";
import { logBackendError, logger } from "@/lib/logger";
import { normalizeEmail, sameAddress } from "@/lib/prismaEmailNormalize";

/**
 * Email fan-out helpers. Kept dependency-light (prisma + email + templates + logger only) so
 * any path can resolve-and-send without an import cycle. Callers name a template and
 * fill its tokens; these helpers only resolve recipients and swallow send/query errors.
 */

export interface HouseholdRecipient { email: string; settings: Record<string, unknown> | null; }

/**
 * Household leads (∪ one extra person, e.g. a participant/requester), deduped by
 * lowercased email, each carrying its own notificationSettings for per-recipient gating.
 * A child participant with no email simply drops out (filtered) and is covered by leads.
 */
export async function resolveHouseholdRecipients(
    householdId: number,
    alsoPersonId?: number | null,
): Promise<HouseholdRecipient[]> {
    try {
        const people = await prisma.person.findMany({
            where: {
                householdId,
                ...(alsoPersonId ? { OR: [leadMembersWhere(), { id: alsoPersonId }] } : leadMembersWhere()),
            },
            select: { email: true, notificationSettings: true },
        });
        const seen = new Set<string>();
        const out: HouseholdRecipient[] = [];
        for (const p of people) {
            if (!p.email) continue;
            const key = p.email.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ email: p.email, settings: (p.notificationSettings as Record<string, unknown> | null) ?? null });
        }
        return out;
    } catch (e) {
        logger.error("resolveHouseholdRecipients failed:", e);
        return [];
    }
}

/**
 * Send one templated email to each recipient. sendTemplated never rejects
 * (failures resolve to `false` and are already persisted via logIntegrationError)
 * — this just fans out, nothing left to catch here.
 */
function fanOutEmails<K extends TemplateKey>(emails: string[], key: K, ctx: TemplateCtx<K>): Promise<boolean[]> {
    return runPaced(emails.map((email) => () => sendTemplated(key, email, ctx)));
}

/** Email every lead of a household. Resolve + fan-out; all errors logged and swallowed. */
export async function emailHouseholdLeads<K extends TemplateKey>(householdId: number, key: K, ctx: TemplateCtx<K>, errorLabel: string): Promise<void> {
    try {
        const leads = await prisma.person.findMany({
            where: householdLeadsWhere(householdId),
            select: { email: true },
        });
        const emails = leads.map((l) => l.email).filter((e): e is string => !!e);
        await fanOutEmails(emails, key, ctx);
    } catch (e) {
        logger.error(errorLabel, e);
    }
}

/** The role lists on Settings → Email, each a group address with its bounced mark. */
const LIST_FIELDS = {
    finance: { field: "financeAlertEmailAddress", bounced: "financeAlertEmailBouncedAt", label: "finance alert address" },
    board: { field: "boardEmailAddress", bounced: "boardEmailBouncedAt", label: "Board address" },
    sysadmin: { field: "sysadminEmailAddress", bounced: "sysadminEmailBouncedAt", label: "sysadmin list" },
    bgReviewer: { field: "bgReviewerEmailAddress", bounced: "bgReviewerEmailBouncedAt", label: "background-check reviewer list" },
} as const satisfies Record<string, { field: Prisma.BoardSettingsScalarFieldEnum; bounced: Prisma.BoardSettingsScalarFieldEnum; label: string }>;

export type EmailList = keyof typeof LIST_FIELDS;

/** Whether `name` is one of the role lists. */
export function isEmailList(name: string): name is EmailList {
    return Object.hasOwn(LIST_FIELDS, name);
}

/** How Settings → Email names the list, e.g. "Board address". */
export function listLabel(list: EmailList): string {
    return LIST_FIELDS[list].label;
}

/** The list's group address, or null while it is unset. A database error rejects. */
export async function listAddress(list: EmailList, db: DbClient = prisma): Promise<string | null> {
    const settings = await db.boardSettings.findUnique({ where: { id: 1 }, select: LIST_SELECT });
    return settings?.[LIST_FIELDS[list].field]?.trim() || null;
}

/**
 * The list's group address, or why nothing may be sent to it: it is unset, or the mail provider
 * reported it bounced. A database error rejects.
 */
export async function listTarget(list: EmailList, db: DbClient = prisma): Promise<{ to: string } | { to: null; reason: string }> {
    const { field, bounced, label } = LIST_FIELDS[list];
    const settings = await db.boardSettings.findUnique({ where: { id: 1 }, select: LIST_SELECT });
    const to = settings?.[field]?.trim();
    if (!to) return { to: null, reason: `The ${label} is not set (Settings → Email)` };
    if (settings?.[bounced]) return { to: null, reason: `The ${label} bounced (Settings → Email)` };
    return { to };
}

/** Marks bounced every list whose address is `address`, each in one write on the address it has now. */
export async function markListBounced(address: string, now = new Date()): Promise<void> {
    const target = normalizeEmail(address);
    if (!target) return;
    for (const { field, bounced } of Object.values(LIST_FIELDS)) {
        const where: Prisma.BoardSettingsWhereInput = { id: 1, [field]: sameAddress(target) };
        const data: Prisma.BoardSettingsUncheckedUpdateManyInput = { [bounced]: now };
        await prisma.boardSettings.updateMany({ where, data });
    }
}

/** Whether `field` is a list's address field on Settings → Email. */
export function isListAddressField(field: string): boolean {
    return Object.values(LIST_FIELDS).some((f) => f.field === field);
}

/** The cleared bounced mark of each list whose address field is among `saved`. */
export function clearedBounces(saved: readonly string[]): Partial<Record<(typeof LIST_FIELDS)[EmailList]["bounced"], null>> {
    return Object.fromEntries(Object.values(LIST_FIELDS).filter(({ field }) => saved.includes(field)).map(({ bounced }) => [bounced, null]));
}

/** The lowercased-unique addresses of a household's leads. A database error rejects. */
export async function householdLeadAddresses(householdId: number, db: DbClient = prisma): Promise<string[]> {
    const leads = await db.person.findMany({ where: householdLeadsWhere(householdId), select: { email: true } });
    const seen = new Set<string>();
    return leads.flatMap((l) => {
        if (!l.email || seen.has(l.email.toLowerCase())) return [];
        seen.add(l.email.toLowerCase());
        return [l.email];
    });
}

const LIST_SELECT = {
    financeAlertEmailAddress: true,
    boardEmailAddress: true,
    sysadminEmailAddress: true,
    bgReviewerEmailAddress: true,
    financeAlertEmailBouncedAt: true,
    boardEmailBouncedAt: true,
    sysadminEmailBouncedAt: true,
    bgReviewerEmailBouncedAt: true,
} as const;

/**
 * Send one email to a role's list address, a group address, so no personal opt-out applies.
 * Unset or bounced, nothing is sent and the gap is logged; Settings → Email and System Status
 * show it too. Resolves to whether the provider accepted the send; never rejects.
 */
export async function emailList<K extends TemplateKey>(list: EmailList, key: K, ctx: TemplateCtx<K>): Promise<boolean> {
    try {
        const target = await listTarget(list);
        if (target.to === null) {
            await logBackendError(new Error(`Email not sent: ${target.reason}`), "emailList", { list, key });
            return false;
        }
        return await sendTemplated(key, target.to, ctx);
    } catch (e) {
        logger.error(`emailList ${list} ${key} failed:`, e);
        return false;
    }
}
