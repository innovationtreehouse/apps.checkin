import { KindedError, type FailureKind } from "@checkin/component-kit";
import { z } from "zod";
import { MailMessageGone, type MailboxReader } from "../contract";

// Gmail API host for the receipt mailbox; the poller calls it with a gmail.readonly access token.
export const GMAIL_API_HOST = "gmail.googleapis.com";
// Google's token-validation endpoint, read only by the vendor live checks.
export const GOOGLE_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";
// The one scope the receipt mailbox's grant may carry.
export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const ListSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).optional(),
  nextPageToken: z.string().optional(),
});
const RawSchema = z.object({ raw: z.string(), internalDate: z.string().regex(/^\d+$/) });
const HistoryIdSchema = z.string().regex(/^\d+$/);
const HistoryMessageSchema = z.object({ id: z.string().min(1), labelIds: z.array(z.string()).optional() });
const HistorySchema = z.object({
  history: z
    .array(
      z.object({
        id: HistoryIdSchema,
        messagesAdded: z.array(z.object({ message: HistoryMessageSchema })).optional(),
        labelsRemoved: z.array(z.object({ message: HistoryMessageSchema, labelIds: z.array(z.string()).optional() })).optional(),
      }),
    )
    .optional(),
  historyId: HistoryIdSchema,
  nextPageToken: z.string().optional(),
});
const ProfileSchema = z.object({ historyId: HistoryIdSchema });
const ErrorBodySchema = z.object({ error: z.object({ message: z.string() }) });
const LabelsSchema = z.object({ labels: z.array(z.object({ id: z.string() })).optional() });
const TokenInfoSchema = z.object({ scope: z.string(), email: z.string().optional() });

// Labels of mail not taken in: what `listRecent`'s query and Gmail's default search leave out.
const NOT_ARRIVED = new Set(["SENT", "DRAFT", "SPAM", "TRASH"]);
// Taking one of these off a message brings it back into the mailbox.
const RETURNED_FROM = ["SPAM", "TRASH"];

/**
 * A read-only reader for one mailbox. Requests name the mailbox as the Gmail user, so a token
 * granted for any other mailbox is refused by Gmail. Errors carry their kind and the status only,
 * never a body; a token-source failure passes through as the source threw it.
 */
export function createGmailReader(mailboxAddress: string, accessToken: () => Promise<string>): MailboxReader {
  const user = userUrl(mailboxAddress);
  const base = `${user}/messages`;
  const send = (url: string) => sendWith(accessToken, url);
  const get = async <T>(url: string, schema: z.ZodType<T>): Promise<T> => read(await send(url), schema);

  return {
    address: mailboxAddress,
    async listRecent(days) {
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const q = new URLSearchParams({ q: `newer_than:${days}d -in:sent -in:drafts`, maxResults: "500" });
        if (pageToken) q.set("pageToken", pageToken);
        const page = await get(`${base}?${q}`, ListSchema);
        ids.push(...(page.messages ?? []).map((m) => m.id));
        pageToken = page.nextPageToken;
      } while (pageToken);
      // Gmail lists newest first.
      return ids.reverse();
    },
    async getRaw(id) {
      const res = await send(`${base}/${encodeURIComponent(id)}?format=raw`);
      if (res.status === 404) throw new MailMessageGone();
      const { raw, internalDate } = await read(res, RawSchema);
      return { raw: Buffer.from(raw, "base64url"), internalDate };
    },
    async history(startId, pageToken) {
      const q = new URLSearchParams({ startHistoryId: startId, maxResults: "500" });
      q.append("historyTypes", "messageAdded");
      q.append("historyTypes", "labelRemoved");
      if (pageToken) q.set("pageToken", pageToken);
      const res = await send(`${user}/history?${q}`);
      if (await isExpiredHistory(res)) return { status: "expired" };
      const page = await read(res, HistorySchema);
      return {
        status: "page",
        records: (page.history ?? []).map((record) => ({ id: record.id, arrivals: arrivals(record) })),
        mailboxHistoryId: page.historyId,
        nextPageToken: page.nextPageToken,
      };
    },
    async currentHistoryId() {
      return (await get(`${user}/profile`, ProfileSchema)).historyId;
    },
  };
}

const userUrl = (mailboxAddress: string) => `https://${GMAIL_API_HOST}/gmail/v1/users/${encodeURIComponent(mailboxAddress)}`;

async function sendWith(accessToken: () => Promise<string>, url: string, init: RequestInit = {}): Promise<Response> {
  const token = await accessToken();
  return fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } }).catch((err: unknown) => {
    throw new KindedError("system", "Gmail did not answer", { cause: err });
  });
}

async function read<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
  if (!res.ok) throw new KindedError(gmailStatusKind(res.status), `Gmail request failed: ${res.status}`);
  const body = schema.safeParse(await res.json().catch(() => undefined));
  if (!body.success) throw new KindedError("bug", "Gmail's answer could not be read");
  return body.data;
}

/**
 * What the vendor live checks ask Google beyond the reader (docs/ops/vendor-assumptions.md, GMAIL
 * rows): the token's scopes, the mailbox's label ids, and whether a label change is refused. The
 * label change sends no label to add or remove, so even a token allowed to modify changes nothing.
 */
export function createGmailProbe(mailboxAddress: string, accessToken: () => Promise<string>) {
  const user = userUrl(mailboxAddress);
  return {
    /** The token's granted scopes and, when Google names it, its account. */
    async tokenInfo(): Promise<{ scopes: string[]; email?: string }> {
      const res = await sendWith(accessToken, GOOGLE_TOKENINFO_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ access_token: await accessToken() }),
      });
      const { scope, email } = await read(res, TokenInfoSchema);
      return { scopes: scope.split(" ").filter(Boolean), email };
    },
    /** Whether the mailbox holds any message older than this many days. */
    async hasMailOlderThan(days: number): Promise<boolean> {
      const q = new URLSearchParams({ q: `older_than:${days}d`, maxResults: "1" });
      return ((await read(await sendWith(accessToken, `${user}/messages?${q}`), ListSchema)).messages ?? []).length > 0;
    },
    async labelIds(): Promise<string[]> {
      return ((await read(await sendWith(accessToken, `${user}/labels`), LabelsSchema)).labels ?? []).map((l) => l.id);
    },
    /** The HTTP status Gmail answers an empty label change on one message. */
    async labelChangeStatus(id: string): Promise<number> {
      const res = await sendWith(accessToken, `${user}/messages/${encodeURIComponent(id)}/modify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ addLabelIds: [], removeLabelIds: [] }),
      });
      return res.status;
    },
  };
}

type HistoryRecord = NonNullable<z.infer<typeof HistorySchema>["history"]>[number];

/** Ids of the messages a record brought in, each once, in the record's order. */
function arrivals(record: HistoryRecord): string[] {
  const added = (record.messagesAdded ?? []).map((m) => m.message);
  const returned = (record.labelsRemoved ?? []).filter((r) => r.labelIds?.some((l) => RETURNED_FROM.includes(l))).map((r) => r.message);
  const ids = [...added, ...returned].filter((m) => !m.labelIds?.some((l) => NOT_ARRIVED.has(l))).map((m) => m.id);
  return [...new Set(ids)];
}

/** Gmail answers 404 for a start ID older than the history it keeps, and 400 naming `startHistoryId` for one it can't use. */
async function isExpiredHistory(res: Response): Promise<boolean> {
  if (res.status === 404) return true;
  if (res.status !== 400) return false;
  const body = ErrorBodySchema.safeParse(await res.json().catch(() => undefined));
  return body.success && /startHistoryId/i.test(body.data.error.message);
}

/** 401/403: the mailbox's access is lost; 404: no such mailbox; 429 and 5xx: Gmail is down or busy. */
export function gmailStatusKind(status: number): FailureKind {
  if (status === 401 || status === 403) return "connection";
  if (status === 404) return "settings";
  if (status === 429 || status >= 500) return "system";
  return "bug";
}
