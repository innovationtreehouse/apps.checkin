import { createHash } from "node:crypto";
import { KindedError, type FailureKind } from "@checkin/component-kit";
import { centsToDollars, type Cents } from "@checkin/money";
import { CREATE, CREATE_JOURNAL, CREATE_SANDBOX_LIST } from "./internal";
import { TEST_NOTE_MARKER, assertPayloadMarked, assertSandboxListWrite } from "./guard";
import { qbPacer, type Pacer } from "./pacer";
import { faultTextOf, type FaultText } from "./faultText";
import type {
  AccessTokenSource,
  QboAccount,
  QboBill,
  QboBillPayment,
  QboClass,
  QboCustomer,
  QboDeposit,
  QboEnv,
  QboJournalEntry,
  QboPreferences,
  QboPurchase,
  QboRealm,
  QboVendor,
  GroundTruthRecord,
} from "./types";

export const MINOR_VERSION = "75";
const PAGE_SIZE = 1000; // QBO's MAXRESULTS ceiling
/** Widest window a reader accepts, so a reader can never walk QuickBooks history. */
export const MAX_WINDOW_DAYS = 93;
const DAY_MS = 86_400_000;
/** How far ahead of QuickBooks' clock the app's may run before createdSince misses an entry. */
const CREATED_SINCE_MARGIN_MS = 3_600_000;
const CREATED_SINCE_MAX_PAGES = 10;
const REQUEST_TIMEOUT_MS = 30_000;

/** A QBO Fault body's numeric codes, and its free text held as a FaultText, which never prints. */
async function faultOf(res: Response): Promise<{ codes: string[]; text: FaultText | null }> {
  try {
    const body = (await res.json()) as { Fault?: { Error?: { code?: unknown; Message?: unknown; Detail?: unknown }[] } };
    const errors = body.Fault?.Error ?? [];
    const codes = errors.map((e) => e.code).filter((c): c is string => typeof c === "string" && /^\d+$/.test(c));
    return { codes, text: faultTextOf(errors) };
  } catch {
    return { codes: [], text: null };
  }
}

/**
 * A good answer's JSON body. One that breaks off or isn't JSON is a system failure, as no answer
 * is: QuickBooks may have applied the request.
 */
async function bodyOf(res: Response, what: string, tid: string | null): Promise<unknown> {
  const failure = `QBO ${what} answered ${res.status} (intuit_tid=${tid}) but the body`;
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    throw new KindedError("system", `${failure} could not be read: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  try {
    return JSON.parse(text);
  } catch {
    // The parse error quotes the body, which can echo names and memos, so it is not kept as the cause.
    throw new KindedError("system", `${failure} is not JSON`);
  }
}

/** A refused login is connection; 403 is too until the logged fault codes show which 403s are settings. */
function statusKind(status: number): FailureKind {
  if (status === 401 || status === 403) return "connection";
  if (status === 429 || status >= 500) return "system";
  return "data";
}

/** A failed QBO request. The message names the status, intuit_tid and fault codes only; `faultText` is finance's alone. */
export class QboRequestError extends KindedError {
  constructor(
    message: string,
    readonly status: number,
    readonly requestId: string | null,
    readonly codes: readonly string[],
    readonly faultText: FaultText | null = null,
  ) {
    super(statusKind(status), codes.length ? `${message}: codes ${codes.join(",")}` : message);
    this.name = "QboRequestError";
  }
}

/** QuickBooks refused a request for its rate limit (429); every request waits until `resumeAt`. */
export class QboThrottledError extends QboRequestError {
  constructor(message: string, requestId: string | null, readonly resumeAt: Date) {
    super(message, 429, requestId, []);
    this.name = "QboThrottledError";
  }
}

/** QuickBooks refused the call for its rate limit (429), after the client's own retry. */
export function isThrottled(e: unknown): boolean {
  return e instanceof QboRequestError && e.status === 429;
}

/** What finance reads when a post it asked for was throttled. */
export const THROTTLED_MESSAGE = "QuickBooks asked the app to slow down, so nothing was changed; try again in a minute";

function apiBase(env: QboEnv): string {
  return env === "production"
    ? "https://quickbooks.api.intuit.com"
    : "https://sandbox-quickbooks.api.intuit.com";
}

export function qboEnvFromEnv(): QboEnv {
  const env = process.env.QBO_ENVIRONMENT ?? "sandbox";
  if (env !== "sandbox" && env !== "production") throw new Error(`QBO_ENVIRONMENT must be sandbox or production, got "${env}"`);
  return env;
}

/** QBO_ENVIRONMENT + QBO_REALM_ID, checked by assertRealmAllowed. */
export function qboRealmFromEnv(): QboRealm {
  const realmId = process.env.QBO_REALM_ID;
  if (!realmId) throw new Error("QBO_REALM_ID must be set");
  const realm = { env: qboEnvFromEnv(), realmId };
  assertRealmAllowed(realm);
  return realm;
}

/** The production company is reachable only from CHECKIN_ENV=prod; anything else, unset included, fails closed. */
export function assertRealmAllowed(realm: QboRealm): void {
  if (realm.env === "production" && process.env.CHECKIN_ENV !== "prod") {
    throw new Error("QBO production realm requires CHECKIN_ENV=prod");
  }
  if (!/^\d+$/.test(realm.realmId)) throw new Error("QBO realmId must be numeric");
}

/** A QBO query string literal: backslash-escapes `\` and `'`, rejects control characters. */
export function qboString(value: string): string {
  if ([...value].some((c) => c < " " || c === "\x7f")) throw new Error("QBO query value contains a control character");
  return `'${value.replace(/[\\']/g, (c) => `\\${c}`)}'`;
}

function parseDate(value: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (!d || d.toISOString().slice(0, 10) !== value) throw new Error(`Invalid QBO date "${value}" (want YYYY-MM-DD)`);
  return d;
}

/** A YYYY-MM-DD calendar date as a QBO query literal. */
export function qboDate(value: string): string {
  parseDate(value);
  return `'${value}'`;
}

/** What the sandbox setup creates with no test marker in a PrivateNote. */
export type SandboxListEntity = "Class" | "Account" | "Customer";

/**
 * The only entities the generic writer may create. A reimbursement is a Bill the app never pays;
 * BillPayment, Payment, JournalEntry and every other entity are refused. An in-kind gift's
 * JournalEntry has its own narrow path, findOrCreateInKindJournal.
 */
export const WRITABLE_ENTITIES = ["Purchase", "Bill", "Deposit", "Vendor"] as const;
export type WritableEntity = (typeof WRITABLE_ENTITIES)[number];

/** One booked line: integer cents to an account, optionally a Class (a bucket's QB ref). */
export interface WriteLine {
  amountCents: Cents;
  accountId: string;
  classId?: string;
  description?: string;
}

/** A card or cash expense, paid from `accountId`. A Check is never written. */
export interface PurchaseFields {
  txnDate: string;
  paymentType: "Cash" | "CreditCard";
  accountId: string;
  vendorId?: string;
  lines: WriteLine[];
  memo?: string;
}

/** A Bill to `vendorId` (a reimbursement). The app creates it and never pays it. */
export interface BillFields {
  txnDate: string;
  vendorId: string;
  dueDate?: string;
  lines: WriteLine[];
  memo?: string;
}

export interface DepositFields {
  txnDate: string;
  depositToAccountId: string;
  lines: WriteLine[];
  memo?: string;
}

/** One JournalEntry line: a debit or credit of positive integer cents to an account. */
export interface JournalLine {
  postingType: "Debit" | "Credit";
  amountCents: Cents;
  accountId: string;
  classId?: string;
  description?: string;
}

export interface JournalEntryFields {
  txnDate: string;
  lines: JournalLine[];
  memo?: string;
}

export interface VendorFields {
  displayName: string;
}

export type TxnWrite =
  | { entity: "Purchase"; fields: PurchaseFields }
  | { entity: "Bill"; fields: BillFields }
  | { entity: "Deposit"; fields: DepositFields };

export type WriteRequest = TxnWrite | { entity: "Vendor"; fields: VendorFields };

// The longest `requestid`, counted as sent: URL-encoded, so `:` and `/` count 3 each. Hypothesis
// (QBO-04): QBO limits the encoded value. 50 sent is the longest accepted so far (48 raw, one `:`);
// 52 sent (48 raw, two `:`) was refused. The live probe measures each form up to this cap.
export const MAX_KEY_SENT = 50;
export const sentLength = (key: string) => encodeURIComponent(key).length;
const KEY_CHARS = "[A-Za-z0-9._:/-]";
const KEY_PATTERN = new RegExp(`^${KEY_CHARS}+$`);
const isAppKey = (key: string) => KEY_PATTERN.test(key) && sentLength(key) <= MAX_KEY_SENT;
const KEY_MARKER = new RegExp(`\\[checkin:(${KEY_CHARS}{1,${MAX_KEY_SENT}})\\]`);
const KEY_MARKERS = new RegExp(KEY_MARKER.source, "g");
const MAX_PRIVATE_NOTE = 4000;

const LANE_PATTERN = /^[a-z][a-z0-9-]{0,14}$/;
// 128 bits of sha256 where the lane leaves room, else what fits the cap: 112 bits for a 15-char lane.
const hashHexChars = (lane: string) => Math.min(32, MAX_KEY_SENT - sentLength(`${lane}:h:`));

declare const qbKeyBrand: unique symbol;

/** An idempotency key the app built. Only qbKey returns one, so passing a plain string is a type error. */
export type QbKey = string & { readonly [qbKeyBrand]: true };

/**
 * The only way a lane builds its idempotency key: `<lane>:<sourceId>` when it is an app key,
 * else `<lane>:h:<sha256 hex>` of it. Deterministic, so a retry sends the same key.
 */
export function qbKey(lane: string, sourceId: string): QbKey {
  if (!LANE_PATTERN.test(lane)) throw new Error(`QBO key lane must match ${LANE_PATTERN}, got "${lane}"`);
  if (!sourceId) throw new Error("QBO key sourceId must not be empty");
  const plain = `${lane}:${sourceId}`;
  if (isAppKey(plain)) return plain as QbKey;
  return `${lane}:h:${createHash("sha256").update(plain).digest("hex").slice(0, hashHexChars(lane))}` as QbKey;
}

/** The caller's idempotency key (from qbKey), sent as QBO `requestid` and written into a created transaction's PrivateNote. */
export function assertAppKey(key: string): void {
  if (!isAppKey(key)) throw new Error(`QBO app key must be ${KEY_CHARS}, at most ${MAX_KEY_SENT} chars URL-encoded, got "${key}"`);
}

/**
 * The app key a created transaction carries in its PrivateNote; undefined on hand-booked entries.
 * A well-formed marker counts anywhere in the note. Two different keys come back space-joined,
 * which equals no key because the key charset has no space, so findMatch sends the entry to a person.
 */
export function appKeyOf(entry: { PrivateNote?: string }): string | undefined {
  const keys = new Set(Array.from((entry.PrivateNote ?? "").matchAll(KEY_MARKERS), (m) => m[1]));
  return keys.size ? [...keys].join(" ") : undefined;
}

/** Every app key a QuickBooks entry's memo carries. */
export const appKeysOf = (entry: { PrivateNote?: string }): string[] => appKeyOf(entry)?.split(" ") ?? [];

function privateNote(memo: string | undefined, key: QbKey, env: QboEnv): string {
  if (memo !== undefined && KEY_MARKER.test(memo)) throw new Error("QBO memo must not carry an app key marker");
  const tagged = env === "sandbox" ? `${TEST_NOTE_MARKER} [checkin:${key}]` : `[checkin:${key}]`;
  const note = memo ? `${memo}\n${tagged}` : tagged;
  if (note.length > MAX_PRIVATE_NOTE) throw new Error(`QBO PrivateNote is ${note.length} chars; the limit is ${MAX_PRIVATE_NOTE}`);
  return note;
}

/** QuickBooks ref ids (accounts, Classes, Vendors) are digits only. */
export function isQuickBooksId(id: string): boolean {
  return /^\d+$/.test(id);
}

function ref(id: string): { value: string } {
  if (!isQuickBooksId(id)) throw new Error(`QBO ref id must be numeric, got "${id}"`);
  return { value: id };
}

function lines(rows: WriteLine[], detailType: "AccountBasedExpenseLineDetail" | "DepositLineDetail") {
  if (rows.length === 0) throw new Error("QBO transaction needs at least one line");
  return rows.map((l) => ({
    Amount: centsToDollars(l.amountCents),
    DetailType: detailType,
    [detailType]: { AccountRef: ref(l.accountId), ...(l.classId !== undefined && { ClassRef: ref(l.classId) }) },
    ...(l.description !== undefined && { Description: l.description }),
  }));
}

/** The request body: only the listed fields of each entity, so no Id, SyncToken or sparse update can be sent. */
function writeBody(req: WriteRequest, key: QbKey, env: QboEnv): Record<string, unknown> {
  switch (req.entity) {
    case "Purchase": {
      const f = req.fields;
      if (f.paymentType !== "Cash" && f.paymentType !== "CreditCard") {
        throw new Error(`QBO Purchase PaymentType must be Cash or CreditCard, got "${String(f.paymentType)}"`);
      }
      parseDate(f.txnDate);
      return {
        TxnDate: f.txnDate,
        PaymentType: f.paymentType,
        AccountRef: ref(f.accountId),
        ...(f.vendorId !== undefined && { EntityRef: { ...ref(f.vendorId), type: "Vendor" } }),
        Line: lines(f.lines, "AccountBasedExpenseLineDetail"),
        PrivateNote: privateNote(f.memo, key, env),
      };
    }
    case "Bill": {
      const f = req.fields;
      parseDate(f.txnDate);
      if (f.dueDate !== undefined) parseDate(f.dueDate);
      return {
        TxnDate: f.txnDate,
        VendorRef: ref(f.vendorId),
        ...(f.dueDate !== undefined && { DueDate: f.dueDate }),
        Line: lines(f.lines, "AccountBasedExpenseLineDetail"),
        PrivateNote: privateNote(f.memo, key, env),
      };
    }
    case "Deposit": {
      const f = req.fields;
      parseDate(f.txnDate);
      return {
        TxnDate: f.txnDate,
        DepositToAccountRef: ref(f.depositToAccountId),
        Line: lines(f.lines, "DepositLineDetail"),
        PrivateNote: privateNote(f.memo, key, env),
      };
    }
    case "Vendor": {
      const name = req.fields.displayName.trim();
      if (!name || [...name].some((c) => c < " " || c === "\x7f")) throw new Error("QBO Vendor DisplayName is empty or has a control character");
      return { DisplayName: name };
    }
  }
}

/** A balanced JournalEntry body: debits equal credits, every amount a positive whole number of cents. */
function journalBody(f: JournalEntryFields, key: QbKey, env: QboEnv): Record<string, unknown> {
  parseDate(f.txnDate);
  const total = (side: JournalLine["postingType"]) => f.lines.filter((l) => l.postingType === side).reduce((sum, l) => sum + l.amountCents, 0);
  for (const l of f.lines) {
    if (l.postingType !== "Debit" && l.postingType !== "Credit") throw new Error(`QBO journal PostingType must be Debit or Credit, got "${String(l.postingType)}"`);
    if (!Number.isSafeInteger(l.amountCents) || l.amountCents <= 0) throw new Error("QBO journal line amounts must be positive whole cents");
  }
  if (total("Debit") === 0 || total("Debit") !== total("Credit")) throw new Error("QBO journal entry is not balanced");
  return {
    TxnDate: f.txnDate,
    Line: f.lines.map((l) => ({
      Amount: centsToDollars(l.amountCents),
      DetailType: "JournalEntryLineDetail",
      JournalEntryLineDetail: { PostingType: l.postingType, AccountRef: ref(l.accountId), ...(l.classId !== undefined && { ClassRef: ref(l.classId) }) },
      ...(l.description !== undefined && { Description: l.description }),
    })),
    PrivateNote: privateNote(f.memo, key, env),
  };
}

/** The entities the created-since read covers: the ones the app creates transactions in. */
interface CreatedEntity {
  Deposit: QboDeposit;
  Purchase: QboPurchase;
  Bill: QboBill;
  JournalEntry: QboJournalEntry;
}

export class QuickBooksClient {
  private readonly tokens: AccessTokenSource;
  private readonly realm: QboRealm;
  /** Which QBO API this client talks to; sandbox writes carry the test marker. */
  get env(): QboEnv {
    return this.realm.env;
  }

  /** `pacer` defaults to the process's shared one; only a test passes its own. */
  constructor(tokens: AccessTokenSource, realm: QboRealm, private readonly pacer: Pacer = qbPacer) {
    assertRealmAllowed(realm);
    this.tokens = tokens;
    this.realm = realm;
  }

  /**
   * Run a QBO SQL-ish query. Callers build `sql` only from qboString/qboDate literals.
   * An expired token is an error for the caller to retry; the client never refreshes.
   */
  async query<T>(sql: string): Promise<T[]> {
    return (await this.queryWithTid<T>(sql)).rows;
  }

  /** A query's rows with its own response's intuit_tid. */
  private async queryWithTid<T>(sql: string): Promise<{ rows: T[]; tid: string | null }> {
    const url = `${apiBase(this.realm.env)}/v3/company/${this.realm.realmId}/query?query=${encodeURIComponent(sql)}&minorversion=${MINOR_VERSION}`;
    const { body, tid } = await this.send("query", url, {});
    const resp = (body as { QueryResponse?: Record<string, T[]> }).QueryResponse ?? {};
    const key = Object.keys(resp).find((k) => Array.isArray(resp[k]));
    return { rows: key ? resp[key] : [], tid };
  }

  private async paged<T>(select: string): Promise<T[]> {
    const out: T[] = [];
    for (let start = 1; ; start += PAGE_SIZE) {
      const page = await this.query<T>(`${select} STARTPOSITION ${start} MAXRESULTS ${PAGE_SIZE}`);
      out.push(...page);
      if (page.length < PAGE_SIZE) break;
    }
    return out;
  }

  /** Every `entity` with TxnDate in [from, to], both inclusive YYYY-MM-DD, at most MAX_WINDOW_DAYS wide. */
  private async between<T>(entity: string, from: string, to: string): Promise<T[]> {
    const days = (parseDate(to).getTime() - parseDate(from).getTime()) / DAY_MS + 1;
    if (days < 1) throw new Error(`QBO window is reversed: ${from} > ${to}`);
    if (days > MAX_WINDOW_DAYS) throw new Error(`QBO window ${from}..${to} is ${days} days; the limit is ${MAX_WINDOW_DAYS}`);
    return this.paged<T>(`SELECT * FROM ${entity} WHERE TxnDate >= ${qboDate(from)} AND TxnDate <= ${qboDate(to)}`);
  }

  /** Purchases = cash/check/card expenses. */
  purchasesBetween(from: string, to: string): Promise<QboPurchase[]> {
    return this.between("Purchase", from, to);
  }

  /** Bills = vendor invoices (a separate QBO entity from Purchase). */
  billsBetween(from: string, to: string): Promise<QboBill[]> {
    return this.between("Bill", from, to);
  }

  billPaymentsBetween(from: string, to: string): Promise<QboBillPayment[]> {
    return this.between("BillPayment", from, to);
  }

  depositsBetween(from: string, to: string): Promise<QboDeposit[]> {
    return this.between("Deposit", from, to);
  }

  journalEntriesBetween(from: string, to: string): Promise<QboJournalEntry[]> {
    return this.between("JournalEntry", from, to);
  }

  /**
   * Every `entity` QuickBooks created since `since`, oldest first and once each. `since` comes from
   * the app's clock and CreateTime from QuickBooks', so the read starts CREATED_SINCE_MARGIN_MS
   * earlier, and callers get entries from before `since`. Each page starts at the last row's
   * CreateTime, inclusive, so a deleted entry or a tie at a page edge skips nothing. `full` means
   * more entries may exist: the read reached CREATED_SINCE_MAX_PAGES, or a full page gave it no
   * later CreateTime to start from. Creation time is kept when finance edits an entry's date, so
   * this finds an entry a dated window misses.
   */
  async createdSince<E extends keyof CreatedEntity>(entity: E, since: Date): Promise<{ entries: CreatedEntity[E][]; full: boolean }> {
    if (Number.isNaN(since.getTime())) throw new Error("QBO createdSince needs a valid time");
    const toSecond = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
    let at = toSecond(since.getTime() - CREATED_SINCE_MARGIN_MS);
    const byId = new Map<string, CreatedEntity[E]>();
    for (let page = 0; page < CREATED_SINCE_MAX_PAGES; page++) {
      const rows = await this.query<CreatedEntity[E]>(
        `SELECT * FROM ${entity} WHERE MetaData.CreateTime >= '${at}' ORDERBY MetaData.CreateTime STARTPOSITION 1 MAXRESULTS ${PAGE_SIZE}`,
      );
      for (const row of rows) byId.set(row.Id, row);
      if (rows.length < PAGE_SIZE) return { entries: [...byId.values()], full: false };
      const last = Date.parse(rows[rows.length - 1].MetaData?.CreateTime ?? "");
      if (Number.isNaN(last) || toSecond(last) <= at) break;
      at = toSecond(last);
    }
    return { entries: [...byId.values()], full: true };
  }

  /** The books closing date (YYYY-MM-DD), or null when finance has set none (absent, null or empty). Throws when the read fails. */
  async bookCloseDate(): Promise<string | null> {
    const { rows: [prefs], tid } = await this.queryWithTid<QboPreferences>("SELECT * FROM Preferences");
    if (!prefs) throw new Error(`QBO Preferences read returned nothing (intuit_tid=${tid})`);
    const date = prefs.AccountingInfoPrefs?.BookCloseDate;
    if (!date) return null;
    parseDate(date);
    return date;
  }

  /** Every `entity` with one of `ids`, at most one page of ids. */
  private async byIds<T>(entity: string, ids: readonly string[]): Promise<T[]> {
    if (ids.length === 0) return [];
    if (ids.length > PAGE_SIZE) throw new Error(`QBO id lookup takes at most ${PAGE_SIZE} ids, got ${ids.length}`);
    // QuickBooks returns 100 rows unless MAXRESULTS says otherwise.
    return this.query<T>(`SELECT * FROM ${entity} WHERE Id IN (${ids.map(qboString).join(", ")}) MAXRESULTS ${ids.length}`);
  }

  /** The BillPayments a Bill's LinkedTxn names. */
  billPaymentsByIds(ids: readonly string[]): Promise<QboBillPayment[]> {
    return this.byIds("BillPayment", ids);
  }

  /** Bills by id: a claimed reimbursement Bill's Balance and LinkedTxn. */
  billsByIds(ids: readonly string[]): Promise<QboBill[]> {
    return this.byIds("Bill", ids);
  }

  /** Purchases by id: a backfilled receipt's hand-booked transaction. */
  purchasesByIds(ids: readonly string[]): Promise<QboPurchase[]> {
    return this.byIds("Purchase", ids);
  }

  depositsByIds(ids: readonly string[]): Promise<QboDeposit[]> {
    return this.byIds("Deposit", ids);
  }

  journalEntriesByIds(ids: readonly string[]): Promise<QboJournalEntry[]> {
    return this.byIds("JournalEntry", ids);
  }

  /** Reference lists for the FINANCE bootstrap; not transaction history. Accounts and Vendors are active ones only. */
  accounts(): Promise<QboAccount[]> {
    return this.paged("SELECT * FROM Account");
  }

  /** Every Class, inactive ones too: QuickBooks returns only active records unless the query names Active. */
  classes(): Promise<QboClass[]> {
    return this.paged("SELECT * FROM Class WHERE Active IN (true, false)");
  }

  vendors(): Promise<QboVendor[]> {
    return this.paged("SELECT * FROM Vendor");
  }

  /** Lookup for bootstrap UIs; mappings store the Id. FullyQualifiedName is "Parent:Child" and unique. */
  async accountNamed(fullyQualifiedName: string): Promise<QboAccount | null> {
    const [a] = await this.query<QboAccount>(`SELECT * FROM Account WHERE FullyQualifiedName = ${qboString(fullyQualifiedName)}`);
    return a ?? null;
  }

  /** The active account with this id, or null. The query names Active, so an inactive account reads as missing, as in accounts(). */
  async accountById(id: string): Promise<QboAccount | null> {
    if (!isQuickBooksId(id)) return null;
    const [a] = await this.query<QboAccount>(`SELECT * FROM Account WHERE Id = ${qboString(id)} AND Active = true`);
    return a ?? null;
  }

  async classNamed(fullyQualifiedName: string): Promise<QboClass | null> {
    const [c] = await this.query<QboClass>(`SELECT * FROM Class WHERE FullyQualifiedName = ${qboString(fullyQualifiedName)}`);
    return c ?? null;
  }

  /** DisplayName is unique across QBO names, so this returns at most one vendor. */
  async vendorNamed(name: string): Promise<QboVendor | null> {
    const [v] = await this.query<QboVendor>(`SELECT * FROM Vendor WHERE DisplayName = ${qboString(name)}`);
    return v ?? null;
  }

  /** Finance's Vendor picker: up to 20 active Vendors whose DisplayName contains `text`. */
  vendorsMatching(text: string): Promise<QboVendor[]> {
    return this.query<QboVendor>(`SELECT * FROM Vendor WHERE DisplayName LIKE ${qboString(`%${text.replace(/%/g, "")}%`)} MAXRESULTS 20`);
  }

  async vendorById(id: string): Promise<QboVendor | null> {
    const [v] = await this.byIds<QboVendor>("Vendor", [id]);
    return v ?? null;
  }

  /** DisplayName is unique across Customers, Vendors and Employees; a new Vendor must not reuse a Customer's. */
  async customerNamed(name: string): Promise<QboCustomer | null> {
    const [c] = await this.query<QboCustomer>(`SELECT * FROM Customer WHERE DisplayName = ${qboString(name)}`);
    return c ?? null;
  }

  /**
   * One QBO request through the shared pacer, with a timeout. A 429 starts the pacer's pause and
   * the request is tried once more after it; a second 429 throws QboThrottledError. An error names
   * the status, intuit_tid and QBO fault codes only; the fault text, which can echo names and
   * memos, rides as a FaultText that never prints. Returns the body with this response's intuit_tid,
   * Intuit's per-request trace id for support.
   */
  private async send(what: string, url: string, init: { method?: "POST"; body?: string }): Promise<{ body: unknown; tid: string | null }> {
    const token = await this.tokens.current();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    for (let attempt = 1; ; attempt++) {
      const done = await this.pacer.acquire();
      try {
        let res: Response;
        try {
          res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        } catch (e) {
          throw new KindedError("system", `QBO ${what} failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
        const tid = res.headers.get("intuit_tid");
        if (res.status === 429) {
          const resumeAt = this.pacer.throttle(res.headers.get("Retry-After"));
          console.warn("[quickbooks] qb_throttled", { operation: what, resumeAt: resumeAt.toISOString(), requestId: tid });
          if (attempt === 1) continue;
          throw new QboThrottledError(`QBO ${what} failed 429 (intuit_tid=${tid})`, tid, resumeAt);
        }
        if (!res.ok) {
          const { codes, text } = await faultOf(res);
          const lane = new URL(url).searchParams.get("requestid")?.split(":")[0] ?? null;
          console.warn("[quickbooks] request failed", { lane, operation: what, status: res.status, codes, requestId: tid });
          throw new QboRequestError(`QBO ${what} failed ${res.status} (intuit_tid=${tid})`, res.status, tid, codes, text);
        }
        return { body: await bodyOf(res, what, tid), tid };
      } finally {
        done();
      }
    }
  }

  /**
   * The app's only write to the books: create one entity of WRITABLE_ENTITIES. There is no
   * update, delete or void. `key` is sent as `requestid`, so QBO answers a quick retry with
   * the first result; the package's callers look the key up first for a retry days later.
   */
  async [CREATE](request: WriteRequest, key: QbKey): Promise<{ Id: string }> {
    if (!(WRITABLE_ENTITIES as readonly string[]).includes(request.entity)) {
      throw new Error(`QBO entity "${String(request.entity)}" is not writable`);
    }
    assertAppKey(key);
    assertRealmAllowed(this.realm);
    return this.post(request.entity, writeBody(request, key, this.realm.env), key);
  }

  /** The one create request: the body is marked for the realm's environment and checked just before it is sent. */
  private async post(entity: WritableEntity | "JournalEntry", body: Record<string, unknown>, key: QbKey): Promise<{ Id: string }> {
    assertPayloadMarked(this.realm.env, entity, body);
    return this.sendCreate(entity, body, `&requestid=${encodeURIComponent(key)}`);
  }

  /** The package's one QuickBooks POST; every caller checks the body first. */
  private async sendCreate(entity: string, body: Record<string, unknown>, query: string): Promise<{ Id: string }> {
    const url = `${apiBase(this.realm.env)}/v3/company/${this.realm.realmId}/${entity.toLowerCase()}?minorversion=${MINOR_VERSION}${query}`;
    const { body: res, tid } = await this.send(`create ${entity}`, url, { method: "POST", body: JSON.stringify(body) });
    const created = (res as Record<string, { Id?: string } | undefined>)[entity];
    if (!created?.Id) throw new Error(`QBO create ${entity} returned no Id (intuit_tid=${tid})`);
    return { Id: created.Id };
  }

  /** Creates one Class, Account or Customer in the sandbox; only the sandbox setup calls it. */
  async [CREATE_SANDBOX_LIST](entity: SandboxListEntity, body: Record<string, unknown>): Promise<{ Id: string }> {
    assertRealmAllowed(this.realm);
    assertSandboxListWrite(this.realm.env, body);
    return this.sendCreate(entity, body, "");
  }

  /** Creates one balanced JournalEntry; only findOrCreateInKindJournal calls it, after checking it credits in-kind income and debits no books-map role's account. */
  async [CREATE_JOURNAL](fields: JournalEntryFields, key: QbKey): Promise<{ Id: string }> {
    assertAppKey(key);
    assertRealmAllowed(this.realm);
    return this.post("JournalEntry", journalBody(fields, key, this.realm.env), key);
  }
}

export function toGroundTruth(p: QboPurchase, entity: "Purchase" | "Bill" = "Purchase"): GroundTruthRecord {
  const vendorRef = p.EntityRef ?? p.VendorRef;
  return {
    qbId: p.Id,
    entity,
    vendor: vendorRef?.name ?? "",
    date: p.TxnDate,
    total: p.TotalAmt,
    tax: p.TxnTaxDetail?.TotalTax ?? 0,
    currency: p.CurrencyRef?.value ?? "USD",
    docNumber: p.DocNumber,
    memo: p.PrivateNote || undefined,
    lines: (p.Line ?? []).map((l) => ({ description: l.Description, amount: l.Amount ?? 0 })),
  };
}
