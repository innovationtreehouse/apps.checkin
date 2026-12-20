import { config } from "@/lib/config";
import { getEmailSenderIdentity } from "@/lib/emailIdentity";
import { receiptMailboxConfig } from "@/lib/receipt/mailboxConfig";

/**
 * One config-health check: an integration/env that must be wired for a feature to
 * work. `ok` is a boolean derived from presence checks (never a secret value);
 * `detail` is static English naming which env var or setting to set, and `href`
 * the page that sets it. Server-only — surfaced
 * to admins + board via /api/system-status/config-health (full list) and the nav
 * badge count in /api/nav/todo-counts.
 */
export type ConfigCheck = { id: string; label: string; ok: boolean; detail: string; href?: string };

/**
 * The config-health checks, in display order. Each entry's `ok` encodes the
 * env-appropriate rule so dev/mock states don't report a false gap (a dev box
 * running the Zoho mock is healthy, not "unconfigured"). Add a check by appending
 * one object — the badge count, the page rows, and the endpoint are all list-driven.
 */
export function getConfigHealth(): ConfigCheck[] {
    const mock = config.zohoMockActive(); // dev/local with real Zoho unset — the designed mock state
    return [
        {
            id: "zoho-esign",
            label: "Zoho e-sign",
            // real OR mock ⇒ sign flow usable (mirrors config.zohoAvailable()).
            ok: config.zohoConfigured() || mock,
            detail: config.zohoConfigured()
                ? "Real integration configured."
                : mock
                  ? "Dev mock active (real secrets unset; expected in non-prod)."
                  : "NOT configured — set ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET / ZOHO_REFRESH_TOKEN.",
        },
        {
            id: "agreement-pdf-s3",
            label: "Agreement PDFs (S3)",
            // The Zoho mock skips the S3 PDF load, so the bucket isn't required when it's active.
            // Presence only: each adopted version's file is checked by its agreement's versions row.
            ok: !!config.agreementPdfBucket() || mock,
            detail: config.agreementPdfBucket()
                ? "Bucket configured. Each agreement is read from its adopted version's key (agreements/<agreement>/<n>.pdf)."
                : mock
                  ? "Not required — Zoho mock skips the S3 PDF load."
                  : "NOT configured — set AGREEMENT_PDF_S3_BUCKET (signing either agreement 503s without it).",
        },
        {
            id: "receipt-files-s3",
            label: "Receipt files (S3)",
            // A laptop uses a temp directory.
            ok: config.isLocal() || !!config.receiptFilesBucket(),
            detail: config.receiptFilesBucket()
                ? "Bucket configured."
                : config.isLocal()
                  ? "Not required on local; files go to a temp directory."
                  : "NOT configured — set RECEIPT_FILES_S3_BUCKET (receipt files 503 without it).",
        },
        {
            id: "zoho-webhook-secret",
            label: "Zoho webhook secret",
            // zohoWebhookSecret() falls back to the fixed mock secret when the mock is active,
            // so this is non-null in dev and null only on a real-but-unwired instance.
            ok: !!config.zohoWebhookSecret(),
            detail: config.zohoWebhookSecret()
                ? "Configured."
                : "NOT configured — set ZOHO_WEBHOOK_SECRET (status webhook fails verification).",
        },
        {
            id: "resend-email",
            label: "Email (Resend)",
            // No mock/fallback for sending. Only a gap in prod — a dev box legitimately runs
            // without an email key, and there's no self-fired mock to keep it green.
            ok: !config.isProd() || !!config.resendApiKey(),
            detail: config.resendApiKey()
                ? "API key configured."
                : config.isProd()
                  ? "NOT configured — set RESEND_API_KEY (outbound email disabled)."
                  : "Not set (fine outside prod; outbound email disabled).",
        },
        {
            id: "s-read-trigger",
            label: "Shopify sync trigger",
            // A laptop has no AWS to invoke, so this is only a gap on a deployed instance
            // (dev included — dev has its own s-read-dev-trigger). Same shape as Resend above.
            ok: config.isLocal() || !!config.sReadTriggerFunction(),
            detail: config.sReadTriggerFunction()
                ? "Trigger function configured."
                : config.isLocal()
                  ? "Not set (fine on local; no AWS to invoke)."
                  : "NOT configured — set S_READ_TRIGGER_FUNCTION (the board's 'Sync Shopify now' button 503s without it).",
        },
        {
            id: "s-read-mirror",
            label: "Shopify mirror (read)",
            // Distinct from the trigger above: that one ASKS s-read to sync, this one READS
            // what s-read wrote. Different wiring, and an env can have either without the
            // other — so they are two checks, not one.
            //
            // Deliberately checks the RESOLVED url, not a raw env var: in AWS there is no
            // mirror connection string — it's derived from DATABASE_URL + SHOPIFY_READ_DB
            // (config.shopifyReadDatabaseUrl()), and SHOPIFY_READ_DATABASE_URL is only a
            // local-dev override. Naming one var would report a false gap on whichever of
            // the two paths the env doesn't use.
            ok: config.isLocal() || !!config.shopifyReadDatabaseUrl(),
            detail: config.shopifyReadDatabaseUrl()
                ? "Mirror connection configured."
                : config.isLocal()
                  ? "Not set (fine on local; no mirror to read)."
                  : "NOT configured — set SHOPIFY_READ_DB ('Live payment' stays blank and the reconciler backstop no-ops).",
        },
        {
            id: "receipt-ocr",
            label: "Receipt reading (OCR)",
            // A deployed instance always uses the real reader (configure.ts); a laptop reads fixtures.
            ok: config.isLocal() || !!config.anthropicApiKey(),
            detail: config.anthropicApiKey()
                ? "API key configured."
                : config.isLocal()
                  ? "Not required on local; receipts are read from fixtures."
                  : "NOT configured — set ANTHROPIC_API_KEY (uploaded and mailed receipts land in OCR failed).",
        },
        receiptMailboxCheck(),
    ];
}

function receiptMailboxCheck(): ConfigCheck {
    const mailbox = receiptMailboxConfig();
    const label = "Receipt mailbox";
    if (mailbox.bound) return { id: "receipt-mailbox", label, ok: true, detail: "Mail intake configured." };
    if (mailbox.refused) return { id: "receipt-mailbox", label, ok: false, detail: `NOT bound — ${mailbox.refused}.` };
    // Only production must read mail; dev and ops-stg may run without a mailbox.
    const required = config.isProd() && !config.isStaging();
    return {
        id: "receipt-mailbox",
        label,
        ok: !required,
        detail: required
            ? "NOT configured — set GMAIL_REFRESHER_FN and RECEIPT_MAILBOX_ADDRESS (mailed receipts are not read)."
            : "Not set (fine outside prod; mailed receipts are not read).",
    };
}

const READ_TIMEOUT_MS = 5_000;

/** A live System Status read that gives up after five seconds, so an outage cannot hang the page. */
export function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not answer within ${READ_TIMEOUT_MS / 1000} seconds`)), READ_TIMEOUT_MS);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** The Settings → Email values that must be set, in display order, with a list's bounced mark: the addresses, and the org's EIN for donor letters. */
export const REQUIRED_EMAIL_ADDRESSES = [
    { id: "finance-alert-address", field: "financeAlertEmailAddress", bounced: "financeAlertEmailBouncedAt", label: "Finance alert address" },
    { id: "board-address", field: "boardEmailAddress", bounced: "boardEmailBouncedAt", label: "Board address" },
    { id: "sysadmin-address", field: "sysadminEmailAddress", bounced: "sysadminEmailBouncedAt", label: "Sysadmin list" },
    { id: "bg-reviewer-address", field: "bgReviewerEmailAddress", bounced: "bgReviewerEmailBouncedAt", label: "Background-check reviewer list" },
    { id: "finance-contact-address", field: "financeContactEmail", bounced: null, label: "Finance contact address" },
    { id: "tax-id-number", field: "taxIdNumber", bounced: null, label: "Org's EIN" },
] as const;

export type RequiredEmailField = (typeof REQUIRED_EMAIL_ADDRESSES)[number]["field"];
type BouncedEmailField = NonNullable<(typeof REQUIRED_EMAIL_ADDRESSES)[number]["bounced"]>;

/** Selects the required addresses and the lists' bounced marks from BoardSettings. */
export const REQUIRED_EMAIL_SELECT = Object.fromEntries(
    REQUIRED_EMAIL_ADDRESSES.flatMap(({ field, bounced }): [string, true][] => (bounced ? [[field, true], [bounced, true]] : [[field, true]])),
) as Record<RequiredEmailField | BouncedEmailField, true>;

type EmailSettings = Partial<Record<RequiredEmailField, string | null> & Record<BouncedEmailField, Date | null>>;

/** One row per required address: a gap until a person enters it on Settings → Email, or saves a bounced list's address again. */
export function emailAddressChecks(settings: EmailSettings | null | undefined): ConfigCheck[] {
    return REQUIRED_EMAIL_ADDRESSES.map(({ id, field, bounced, label }) => {
        const set = !!settings?.[field];
        const didBounce = set && !!bounced && !!settings?.[bounced];
        return {
            id,
            label,
            ok: set && !didBounce,
            detail: !set
                ? `NOT set — set the ${label} on Settings → Email.`
                : didBounce
                  ? `BOUNCED — nothing is sent to the ${label} until it is changed, or confirmed fixed, on Settings → Email.`
                  : "Set.",
            href: "/settings/email",
        };
    });
}

/** The From address outbound mail is sent from, by EMAIL_FROM or Settings → Email; with neither set no email is sent. */
export async function emailFromCheck(): Promise<ConfigCheck> {
    const { from } = await getEmailSenderIdentity();
    return {
        id: "from-address",
        label: "From address",
        ok: !!from,
        detail: from ? "Set." : "NOT set — set the From address on Settings → Email, or EMAIL_FROM (no email is sent without it).",
        href: "/settings/email",
    };
}

/** Count of failing checks — the red nav-badge number. */
export function openConfigIssues(checks: ConfigCheck[] = getConfigHealth()): number {
    return checks.filter((c) => !c.ok).length;
}
