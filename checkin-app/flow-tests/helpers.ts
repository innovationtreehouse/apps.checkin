/**
 * Flow-test helpers: drive the *running* dev server over HTTP (no in-process
 * imports), authenticating through the local persona-mint flow like a browser.
 * Used only by `*.flow.test.ts` against a live server (see AGENTS.md → Flow tests).
 */

import { Client } from "pg";

export const BASE = process.env.FLOW_BASE_URL || "http://localhost:4000";

type Jar = Map<string, string>;

function absorb(jar: Jar, res: Response): void {
    for (const c of res.headers.getSetCookie()) {
        const pair = c.split(";", 1)[0];
        const eq = pair.indexOf("=");
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
}

const header = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

export interface Session { jar: Jar; personaId: number; }

/** Sign in as a seeded persona (by email) via persona-mint; returns its cookie jar and resolved persona id. */
export async function loginAs(email: string): Promise<Session> {
    const jar: Jar = new Map();

    // Persona ids are autoincrement (vary per seed) — resolve by stable email.
    // Searched, because the unfiltered list is capped and minted families push people off it.
    const res = await fetch(`${BASE}/api/auth/dev-personas?q=${encodeURIComponent(email)}`).catch(() => null);
    if (!res) {
        throw new Error(
            `no server reachable at ${BASE}. Flow tests don't start one — run ` +
            `'npm run test:flow:standalone' (spins Postgres + a seeded dev server via ` +
            `docker), or start 'npm run dev' yourself first and rerun 'npm run test:flow'.`,
        );
    }
    const list = await res.json();
    const persona = (list.personas ?? []).find((p: { email: string }) => p.email === email);
    if (!persona) throw new Error(`dev persona not found: ${email} (need CHECKIN_ENV=local + a seeded DB)`);

    const csrfRes = await fetch(`${BASE}/api/auth/csrf`);
    absorb(jar, csrfRes);
    const { csrfToken } = await csrfRes.json();

    const cb = await fetch(`${BASE}/api/auth/callback/persona-mint`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: header(jar) },
        body: new URLSearchParams({ csrfToken, personaId: String(persona.id), mode: "impersonate", callbackUrl: `${BASE}/`, json: "true" }),
        redirect: "manual",
    });
    absorb(jar, cb);
    if (![...jar.keys()].some((k) => k.includes("session-token"))) {
        throw new Error(`login failed for ${email}: no session cookie set`);
    }
    return { jar, personaId: persona.id };
}

/** A QuickBooks Class id no other bucket holds: a bucket is created with its own Class. */
export function newClassId(): string {
    return `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
}

/** Today in the org's configured zone, as YYYY-MM-DD: the day the server judges a receipt's age from. */
export async function orgToday(): Promise<string> {
    const sysadmin = await loginAs("boardmember@example.com");
    const { json } = await api<{ settings: { timezone: string } }>(sysadmin, "/api/admin/settings/localization");
    return new Intl.DateTimeFormat("en-CA", { timeZone: json.settings.timezone }).format(new Date());
}

/** The id of an active account of `accountType` in the server's QuickBooks account list. */
export async function accountOfType(finance: Session, accountType: string): Promise<string> {
    const accounts = await api<{ id: string; accountType: string; active: boolean }[]>(finance, "/api/books-map/quickbooks-accounts");
    const found = accounts.json.find((a) => a.accountType === accountType && a.active);
    if (!found) throw new Error(`No active ${accountType} account in the QuickBooks list`);
    return found.id;
}

/** Fetch JSON from the running server, attaching a session's cookies when given. */
export async function api<T = unknown>(
    session: Session | null,
    path: string,
    init: RequestInit = {},
): Promise<{ status: number; json: T }> {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    if (session) headers.cookie = header(session.jar);
    if (init.body && !headers["content-type"]) headers["content-type"] = "application/json";
    const res = await fetch(`${BASE}${path}`, { ...init, headers, redirect: "manual" });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, json: json as T };
}

/** `uploaded` is the moment between a reading being saved and its checks moving the receipt on. */
const READING_STATES = ["ocr_queued", "auto_upload", "uploaded"];

/** One receipt's read: on a 200 its receipt, unwrapped from beside its outcome notice; otherwise the answer as it is. */
export async function readReceipt<T>(s: Session | null, id: string): Promise<{ status: number; json: T }> {
    const res = await api<{ ReceiptView: T }>(s, `/api/receipts/${encodeURIComponent(id)}`);
    return { status: res.status, json: res.status === 200 ? res.json.ReceiptView : (res.json as unknown as T) };
}

/**
 * A receipt upload's answer once its background reading has landed and its checks have run: the
 * receipt re-read until it leaves the reading states, for up to 60 seconds. Any other answer is returned as it is.
 */
export async function untilRead<T extends { id: string; state: string }>(s: Session | null, res: { status: number; json: T }): Promise<{ status: number; json: T }> {
    if (res.status !== 200 || !READING_STATES.includes(res.json.state)) return res;
    const until = Date.now() + 60_000;
    for (;;) {
        await new Promise((r) => setTimeout(r, 250));
        const read = await readReceipt<T>(s, res.json.id);
        if (read.status !== 200 || !READING_STATES.includes(read.json.state)) return read;
        if (Date.now() > until) throw new Error(`receipt ${res.json.id} still ${read.json.state} after 60 s`);
    }
}

/**
 * Finance's Different purchases on a held receipt: reads its duplicate group and sends the live
 * members as the ids shown, as the compare panel does.
 */
export async function differentPurchases<T = unknown>(finance: Session, receiptId: string): Promise<{ status: number; json: T }> {
    const group = await api<{ members: Array<{ id: string; state: string }> }>(finance, `/api/receipts/${receiptId}/duplicate-group`);
    if (group.status !== 200) throw new Error(`duplicate group of ${receiptId}: ${group.status}`);
    const shownIds = group.json.members.filter((m) => m.state !== "discarded").map((m) => m.id);
    return api<T>(finance, `/api/receipts/${receiptId}/different-purchases`, { method: "POST", body: JSON.stringify({ shownIds }) });
}

/** A check review as the reviewer queue returns it. */
export type QueuedReview = {
    id: number;
    subjectPerson: { id: number } | null;
    requestedForHousehold: { householdMembers: { id: number }[] } | null;
};

/**
 * The check review a household's consent opened, found in `reviewer`'s queue by one of
 * the household's leads. Undefined when the reviewer's queue does not list it.
 */
export async function queuedReviewFor(reviewer: Session, leadId: number): Promise<QueuedReview | undefined> {
    const queue = await api<{ queue: QueuedReview[] }>(reviewer, "/api/membership/reviews");
    if (queue.status !== 200) throw new Error(`review queue: ${queue.status}`);
    return queue.json.queue.find((q) => q.subjectPerson?.id === leadId || q.requestedForHousehold?.householdMembers.some((m) => m.id === leadId));
}

/**
 * Sets the background-check validity window (the fresh seed leaves it unset, which
 * counts every check as expired, so no review clears a household). Returns a restore
 * of the previous value, written to the row because the API refuses an unset window;
 * the restore needs DATABASE_URL.
 */
export async function setBgRecheckMonths(board: Session, months: number): Promise<() => Promise<void>> {
    const before = await api<{ settings: { BoardSettings: { bgRecheckMonths: number } } }>(board, "/api/settings/membership");
    if (before.status !== 200) throw new Error(`read membership settings: ${before.status}`);
    const saved = await api(board, "/api/settings/membership", { method: "PUT", body: JSON.stringify({ perYearVariantClient: true, bgRecheckMonths: months }) });
    if (saved.status !== 200) throw new Error(`set re-check interval: ${saved.status}`);
    const previous = before.json.settings.BoardSettings.bgRecheckMonths;
    return async () => {
        const db = new Client({ connectionString: process.env.DATABASE_URL });
        await db.connect();
        try {
            await db.query(`UPDATE "BoardSettings" SET "bgRecheckMonths" = $1 WHERE id = 1`, [previous]);
        } finally {
            await db.end();
        }
    };
}

/** SQL deleting the check reviews requested for the household of the person with email $1, and their decisions. */
export const DELETE_REQUESTED_REVIEWS = [
    `DELETE FROM "BackgroundCheckAttestation" WHERE "processId" IN (SELECT id FROM "OrgMembershipProcess" WHERE "requestedForHouseholdId" = (SELECT "householdId" FROM "Person" WHERE email = $1))`,
    `DELETE FROM "OrgMembershipProcess" WHERE "requestedForHouseholdId" = (SELECT "householdId" FROM "Person" WHERE email = $1)`,
];
