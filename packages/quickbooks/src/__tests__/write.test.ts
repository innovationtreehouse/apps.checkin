import { readFileSync, readdirSync } from "node:fs";
import { KindedError, kindOf } from "@checkin/component-kit";
import { asCents } from "@checkin/money";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_KEY_SENT, QboRequestError, QboThrottledError, QuickBooksClient, WRITABLE_ENTITIES, appKeyOf, assertAppKey, isThrottled, qbKey, sentLength, type JournalLine, type TxnWrite, type WriteLine, type WriteRequest } from "../client";
import { FaultText } from "../faultText";
import type { MatchRequest, ownEntryOf } from "../match";
import { TRANSIENT_RETRIES, createVendor, faultTextColumn, findOrCreate, findOrCreateInKindJournal, postFailure, postFailureError, retryNextRun, type FindOrCreateRequest, type InKindJournalRequest } from "../write";
import type { AccessTokenSource, QboDeposit } from "../types";
import { CREATE, CREATE_JOURNAL, uncheckedKey } from "../internal";
import * as pkg from "../index";
import * as accountTypes from "../accountTypes";

const tokens: AccessTokenSource = { current: async () => "tok" };
const sandbox = { env: "sandbox" as const, realmId: "123" };
const KEY = qbKey("income", "gid://shopify/ShopifyPaymentsPayout/9001");

let fetchMock: ReturnType<typeof vi.fn>;
type Call = { url: URL; method: string; body?: Record<string, unknown> };
const calls = (): Call[] =>
  fetchMock.mock.calls.map(([u, init]) => {
    const i = (init ?? {}) as RequestInit;
    return { url: new URL(u as string), method: i.method ?? "GET", body: i.body ? JSON.parse(i.body as string) : undefined };
  });
const posts = () => calls().filter((c) => c.method === "POST");
const queries = () => calls().filter((c) => c.method === "GET").map((c) => c.url.searchParams.get("query")!);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { intuit_tid: "tid-w" } });
const rows = (entity: string, list: unknown[]) => json({ QueryResponse: list.length ? { [entity]: list } : {} });
const prefs = (BookCloseDate?: string) => rows("Preferences", [{ AccountingInfoPrefs: BookCloseDate === undefined ? {} : { BookCloseDate } }]);

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const deposit: TxnWrite = {
  entity: "Deposit",
  fields: {
    txnDate: "2025-03-05",
    depositToAccountId: "35",
    lines: [
      { amountCents: asCents(100_00), accountId: "80", classId: "7", description: "Camp" },
      { amountCents: asCents(23_45), accountId: "81" },
      { amountCents: asCents(-3_00), accountId: "90" },
    ],
    memo: "Shopify payout",
  },
};
const purchase: TxnWrite = {
  entity: "Purchase",
  fields: { txnDate: "2025-03-05", paymentType: "CreditCard", accountId: "41", vendorId: "5", lines: [{ amountCents: asCents(19_99), accountId: "60", classId: "7" }] },
};
const bill: TxnWrite = {
  entity: "Bill",
  fields: { txnDate: "2025-03-05", vendorId: "5", dueDate: "2025-04-04", lines: [{ amountCents: asCents(42_10), accountId: "60" }] },
};

const req = (over: Partial<FindOrCreateRequest> = {}): FindOrCreateRequest => ({
  write: deposit,
  key: KEY,
  window: { from: "2025-03-03", to: "2025-03-10" },
  closedThrough: "2025-03-01",
  mayCreate: true,
  claimedIds: new Set(),
  excludedIds: new Set(),
  ...over,
});

const client = () => new QuickBooksClient(tokens, sandbox);
const qboDeposit = (Id: string, TxnDate: string, TotalAmt: number, PrivateNote?: string): QboDeposit => ({
  Id,
  TxnDate,
  TotalAmt,
  DepositToAccountRef: { value: "35" },
  PrivateNote,
});

describe("closed-enum writer", () => {
  it("writes only Purchase, Bill, Deposit and Vendor", () => {
    expect(WRITABLE_ENTITIES).toEqual(["Purchase", "Bill", "Deposit", "Vendor"]);
  });

  it.each(["BillPayment", "Payment", "JournalEntry", "Customer", "Account", "Transfer"])("refuses %s before any request", async (entity) => {
    const forged = { entity, fields: deposit.fields } as unknown as WriteRequest;
    await expect(client()[CREATE](forged, KEY)).rejects.toThrow(/not writable/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a Check-type Purchase", async () => {
    const check = { entity: "Purchase", fields: { ...purchase.fields, paymentType: "Check" } } as unknown as WriteRequest;
    await expect(client()[CREATE](check, KEY)).rejects.toThrow(/Cash or CreditCard/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes only Cents as a line's amount: a plain number is refused at compile time", () => {
    type LineAmount = WriteLine["amountCents"] | JournalLine["amountCents"];
    type Refused<T> = [T] extends [LineAmount] ? false : true;
    const refused: Refused<number> = true;
    const taken: Refused<ReturnType<typeof asCents>> = false;
    expect(refused && !taken).toBe(true);
  });

  it("has exactly one QuickBooks POST in the package source, the create path", () => {
    const dir = join(__dirname, "..");
    const hits = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && f !== "oauth.ts")
      .flatMap((f) => (readFileSync(join(dir, f), "utf-8").match(/method:\s*"(POST|PUT|PATCH|DELETE)"/g) ?? []).map((m) => `${f}:${m}`));
    expect(hits).toEqual(['client.ts:method: "POST"']);
  });

  it("sends only allowlisted fields: never Id, SyncToken, sparse or an operation", async () => {
    fetchMock.mockResolvedValueOnce(json({ Deposit: { Id: "500" } }));
    await expect(client()[CREATE](deposit, KEY)).resolves.toEqual({ Id: "500" });
    const [c] = posts();
    expect(c.url.pathname).toBe("/v3/company/123/deposit");
    expect(c.url.searchParams.get("operation")).toBeNull();
    expect(c.body).toEqual({
      TxnDate: "2025-03-05",
      DepositToAccountRef: { value: "35" },
      Line: [
        { Amount: 100, DetailType: "DepositLineDetail", DepositLineDetail: { AccountRef: { value: "80" }, ClassRef: { value: "7" } }, Description: "Camp" },
        { Amount: 23.45, DetailType: "DepositLineDetail", DepositLineDetail: { AccountRef: { value: "81" } } },
        { Amount: -3, DetailType: "DepositLineDetail", DepositLineDetail: { AccountRef: { value: "90" } } },
      ],
      PrivateNote: `Shopify payout\n[checkin-test] [checkin:${KEY}]`,
    });
  });

  it("builds a Purchase against the paying account and a Bill to the vendor", async () => {
    fetchMock.mockResolvedValueOnce(json({ Purchase: { Id: "1" } })).mockResolvedValueOnce(json({ Bill: { Id: "2" } }));
    await client()[CREATE](purchase, qbKey("k", "1"));
    await client()[CREATE](bill, qbKey("k", "2"));
    const [p, b] = posts();
    expect(p.body).toEqual({
      TxnDate: "2025-03-05",
      PaymentType: "CreditCard",
      AccountRef: { value: "41" },
      EntityRef: { value: "5", type: "Vendor" },
      Line: [{ Amount: 19.99, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "60" }, ClassRef: { value: "7" } } }],
      PrivateNote: "[checkin-test] [checkin:k:1]",
    });
    expect(b.body).toEqual({
      TxnDate: "2025-03-05",
      VendorRef: { value: "5" },
      DueDate: "2025-04-04",
      Line: [{ Amount: 42.1, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "60" } } }],
      PrivateNote: "[checkin-test] [checkin:k:2]",
    });
  });

  it("sends the caller's key as requestid on every write", async () => {
    const writes: WriteRequest[] = [deposit, purchase, bill, { entity: "Vendor", fields: { displayName: "TEST-Ann" } }];
    for (const w of writes) fetchMock.mockResolvedValueOnce(json({ [w.entity]: { Id: "9" } }));
    for (const [i, w] of writes.entries()) await client()[CREATE](w, qbKey("key", `${i}`));
    expect(posts().map((c) => [c.url.pathname.split("/").pop(), c.url.searchParams.get("requestid")])).toEqual([
      ["deposit", "key:0"],
      ["purchase", "key:1"],
      ["bill", "key:2"],
      ["vendor", "key:3"],
    ]);
  });

  it.each([
    ["a quote", "k'1"],
    ["a space", "k 1"],
    ["empty", ""],
    ["51 chars", "k".repeat(51)],
  ])("rejects a key with %s", async (_, key) => {
    await expect(client()[CREATE](deposit, uncheckedKey(key))).rejects.toThrow(/app key/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects non-numeric refs, empty lines and a forged key marker", async () => {
    const bad: TxnWrite[] = [
      { entity: "Deposit", fields: { ...deposit.fields, depositToAccountId: "35' OR 1=1" } },
      { entity: "Deposit", fields: { ...deposit.fields, lines: [] } },
      { entity: "Deposit", fields: { ...deposit.fields, memo: "[checkin:other]" } },
      { entity: "Deposit", fields: { ...deposit.fields, txnDate: "2025-02-30" } },
    ];
    for (const w of bad) await expect(client()[CREATE](w, KEY)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces a QBO rejection with the intuit_tid and fault codes, never the fault text", async () => {
    const fault = { Fault: { Error: [{ Message: "Duplicate Name Exists Error", Detail: "The name supplied already exists: Pat O'Neil", code: "6240" }], type: "ValidationFault" } };
    fetchMock.mockResolvedValueOnce(json(fault, 400));
    const err = await client()[CREATE](deposit, KEY).catch((e: Error) => e);
    expect(String(err)).toMatch(/create Deposit failed 400 \(intuit_tid=tid-w\): codes 6240$/);
    expect(String(err)).not.toMatch(/Pat|Duplicate/);
  });

  it("has no public create: the package exports no way to write without the key lookup", () => {
    const c = client() as unknown as Record<string, unknown>;
    expect(c.create).toBeUndefined();
    expect(Object.values(pkg)).not.toContain(CREATE);
    const pkgJson = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf-8")) as { exports: Record<string, unknown> };
    expect(Object.keys(pkgJson.exports)).toEqual([".", "./oauth", "./accountTypes"]);
    expect(Object.values(accountTypes)).not.toContain(CREATE);
  });

  it("keys the writer with a registered symbol, so a second loaded copy of the module matches", () => {
    expect(CREATE).toBe(Symbol.for("@checkin/quickbooks.create"));
  });
});

describe("request limits", () => {
  it("sends every request with a timeout signal", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(prefs()).mockResolvedValueOnce(json({ Deposit: { Id: "1" } }));
    await findOrCreate(client(), req());
    for (const [, init] of fetchMock.mock.calls) expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it("retries a 429 once after the pacer's Retry-After pause, with the same requestid", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(json({ Deposit: { Id: "5" } }));
    await expect(client()[CREATE](deposit, KEY)).resolves.toEqual({ Id: "5" });
    expect(posts().map((c) => c.url.searchParams.get("requestid"))).toEqual([KEY, KEY]);
  });

  it("throws QboThrottledError on a second 429, as a system failure with its resume time", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "0" } }));
    const err = await client()[CREATE](deposit, KEY).catch((e: unknown) => e);
    expect(String(err)).toMatch(/failed 429/);
    expect(kindOf(err)).toBe("system");
    expect(err).toBeInstanceOf(QboThrottledError);
    expect(err).toMatchObject({ status: 429, resumeAt: expect.any(Date) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("findOrCreate marks a create throttled twice as a throttled failure; no other failure is", async () => {
    const throttled = new Response("", { status: 429, headers: { "Retry-After": "0" } });
    fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(prefs()).mockResolvedValueOnce(throttled).mockResolvedValueOnce(throttled.clone());
    expect(await findOrCreate(client(), req())).toMatchObject({ kind: "failed", throttled: true, onCreate: true });
    expect(isThrottled(new QboRequestError("QBO query failed 429", 429, null, []))).toBe(true);
    expect(isThrottled(new QboRequestError("QBO query failed 503", 503, null, []))).toBe(false);
    expect(postFailure(new QboRequestError("QBO create failed 503", 503, null, []))).not.toHaveProperty("throttled");
  });

  it("logs each refusal once with its lane, operation, status, codes and request id, never the fault text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(json({ Fault: { Error: [{ code: "6240", Detail: "Pat O'Neil" }] } }, 400));
    await client()[CREATE](deposit, KEY).catch(() => {});
    expect(warn.mock.calls).toEqual([
      ["[quickbooks] request failed", { lane: "income", operation: "create Deposit", status: 400, codes: ["6240"], requestId: "tid-w" }],
    ]);
    warn.mockRestore();
  });

  it("returns failed when a request times out, without posting", async () => {
    fetchMock.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    await expect(findOrCreate(client(), req())).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/timeout/), failure: "system" });
    expect(posts()).toEqual([]);
  });

  it("returns failed as system when a create's answer breaks off, without posting again", async () => {
    const brokenOff = new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: 200 });
    fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(prefs()).mockResolvedValueOnce(brokenOff);
    await expect(findOrCreate(client(), req())).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/create Deposit/), failure: "system", onCreate: true });
    expect(posts()).toHaveLength(1);
  });
});

describe("prod-realm guard on writes", () => {
  const prod = { env: "production" as const, realmId: "9" };

  it("writes to production only while CHECKIN_ENV=prod", async () => {
    vi.stubEnv("CHECKIN_ENV", "prod");
    const c = new QuickBooksClient(tokens, prod);
    fetchMock.mockResolvedValueOnce(json({ Deposit: { Id: "1" } }));
    await c[CREATE](deposit, KEY);
    expect(posts()[0].url.host).toBe("quickbooks.api.intuit.com");

    for (const env of ["dev", "local", "", "PROD"]) {
      vi.stubEnv("CHECKIN_ENV", env);
      await expect(c[CREATE](deposit, KEY)).rejects.toThrow(/CHECKIN_ENV=prod/);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("writes to the sandbox from any env", async () => {
    vi.stubEnv("CHECKIN_ENV", "dev");
    fetchMock.mockResolvedValueOnce(json({ Deposit: { Id: "1" } }));
    await client()[CREATE](deposit, KEY);
    expect(posts()[0].url.host).toBe("sandbox-quickbooks.api.intuit.com");
  });
});

describe("qbKey", () => {
  it("builds the only key a caller may hand over: a plain string is refused at compile time", () => {
    type CallerKey = MatchRequest["key"] | FindOrCreateRequest["key"] | InKindJournalRequest["key"] | Parameters<typeof ownEntryOf>[1] | Parameters<typeof createVendor>[2];
    type Refused<T> = [T] extends [CallerKey] ? false : true;
    const refused: Refused<string> = true;
    const taken: Refused<ReturnType<typeof qbKey>> = false;
    expect(refused && !taken).toBe(true);
  });

  it("keeps a short source id readable", () => {
    expect(qbKey("income", "gid://shopify/9001")).toBe("income:gid://shopify/9001");
  });

  // A 15-char lane: the longest LANE_PATTERN allows.
  const LANE = "abcdefghijklmno";

  it("keeps a plain key up to the cap as sent, and hashes one char past it", () => {
    const longest = qbKey(LANE, "x".repeat(32));
    expect(longest).toBe(`${LANE}:${"x".repeat(32)}`);
    expect(sentLength(longest)).toBe(MAX_KEY_SENT);
    expect(qbKey(LANE, "x".repeat(33))).toMatch(new RegExp(`^${LANE}:h:[0-9a-f]{28}$`));
    expect(() => assertAppKey(longest)).not.toThrow();
    expect(() => assertAppKey(`${longest}x`)).toThrow(/at most 50 chars URL-encoded/);
  });

  it("counts a colon or slash as the three chars it is sent as", () => {
    const fits = `in-kind:${"x".repeat(MAX_KEY_SENT - 10)}`;
    expect(sentLength(fits)).toBe(MAX_KEY_SENT);
    expect(() => assertAppKey(fits)).not.toThrow();
    expect(() => assertAppKey(`${fits.slice(0, -1)}/`)).toThrow(/URL-encoded/);
    expect(() => assertAppKey("x".repeat(MAX_KEY_SENT))).not.toThrow();
    expect(qbKey("in-kind", `receipt:${"x".repeat(MAX_KEY_SENT - 20)}`)).toMatch(/^in-kind:receipt:x+$/);
    expect(qbKey("in-kind", `receipt:${"x".repeat(MAX_KEY_SENT - 19)}`)).toMatch(/^in-kind:h:[0-9a-f]{32}$/);
  });

  it("keeps every lane's longest key within the cap as sent", () => {
    for (const lane of ["expense", "reimbursee", "income", "in-kind", "sandbox", "vendorcheck", "bulk-donation", LANE]) {
      const lengths = Array.from({ length: 60 }, (_, n) => n + 1);
      const sourceIds = ["line 7", ...lengths.flatMap((n) => ["x".repeat(n), `gid://shopify/${"9".repeat(n)}`, `receipt:${"9".repeat(n)}`])];
      for (const sourceId of sourceIds) {
        const key = qbKey(lane, sourceId);
        expect(sentLength(key)).toBeLessThanOrEqual(MAX_KEY_SENT);
        expect(() => assertAppKey(key)).not.toThrow();
        expect(appKeyOf({ PrivateNote: `[checkin:${key}]` })).toBe(key);
      }
    }
  });

  it("builds the longest hashed key at the cap as sent", () => {
    const key = qbKey("vendorcheck", "line 7");
    expect(key).toMatch(/^vendorcheck:h:[0-9a-f]{32}$/);
    expect(sentLength(key)).toBe(MAX_KEY_SENT);
  });

  it("still reads a 48-char key built before the cap counted encoded chars", () => {
    const old = `bulk-donation:h:${"a".repeat(32)}`;
    expect(appKeyOf({ PrivateNote: `memo\n[checkin:${old}]` })).toBe(old);
  });

  it("hashes a key that would pass the limit, deterministically", () => {
    const long = "org_cm1x2y3z4a5b6c7d8e9f0g1h2:disb_cm9z8y7x6w5v4u3t2s1r0q9p8";
    const key = qbKey("bulk-donation", long);
    expect(key).toMatch(/^bulk-donation:h:[0-9a-f]{30}$/);
    expect(qbKey("bulk-donation", long)).toBe(key);
    expect(qbKey("bulk-donation", `${long}x`)).not.toBe(key);
    expect(() => assertAppKey(key)).not.toThrow();
  });

  it("hashes a source id outside the key charset", () => {
    expect(qbKey("expense", "line 7")).toMatch(/^expense:h:[0-9a-f]{32}$/);
  });

  it("rejects a bad lane or empty source id", () => {
    for (const lane of ["", "Income", "in:come", "a-lane-name-too-long"]) expect(() => qbKey(lane, "1")).toThrow(/lane/);
    expect(() => qbKey("income", "")).toThrow(/sourceId/);
  });
});

describe("appKeyOf", () => {
  it("reads the key a created entry carries and ignores hand memos", () => {
    expect(appKeyOf({ PrivateNote: `Shopify payout\n[checkin:${KEY}]` })).toBe(KEY);
    expect(appKeyOf({ PrivateNote: "Deposit from bank feed" })).toBeUndefined();
    expect(appKeyOf({})).toBeUndefined();
  });

  it("reads a well-formed marker anywhere in the note, standing alone", () => {
    expect(appKeyOf({ PrivateNote: `[checkin:${KEY}]` })).toBe(KEY);
    expect(appKeyOf({ PrivateNote: `[checkin:${KEY}]\nnote added after` })).toBe(KEY);
    expect(appKeyOf({ PrivateNote: `Shopify payout [checkin:${KEY}] copied` })).toBe(KEY);
    expect(appKeyOf({ PrivateNote: `[checkin:${KEY}]\n[checkin:${KEY}]` })).toBe(KEY);
  });

  it("reads a marker next to punctuation or text", () => {
    expect(appKeyOf({ PrivateNote: "Memo:[checkin:k-1]" })).toBe("k-1");
    expect(appKeyOf({ PrivateNote: "([checkin:k-1])" })).toBe("k-1");
    expect(appKeyOf({ PrivateNote: "x[checkin:k-1]x" })).toBe("k-1");
  });

  it("ignores a malformed marker", () => {
    expect(appKeyOf({ PrivateNote: "[checkin:k 1]" })).toBeUndefined();
    expect(appKeyOf({ PrivateNote: "[checkin:]" })).toBeUndefined();
    expect(appKeyOf({ PrivateNote: "[ checkin:k-1]" })).toBeUndefined();
    expect(appKeyOf({ PrivateNote: `[checkin:${"k".repeat(MAX_KEY_SENT + 1)}]` })).toBeUndefined();
  });

  it("returns two different markers space-joined, so they equal no key", () => {
    expect(appKeyOf({ PrivateNote: "[checkin:k-1]\n[checkin:k-2]" })).toBe("k-1 k-2");
  });
});

describe("findOrCreate", () => {
  it("found on amount: links the hand entry and posts nothing", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", [qboDeposit("10", "2025-03-06", 120.45)]));
    await expect(findOrCreate(client(), req())).resolves.toEqual({ kind: "found", id: "10", via: "amount", txnDate: "2025-03-06" });
    expect(queries()).toEqual([
      "SELECT * FROM Deposit WHERE TxnDate >= '2025-03-03' AND TxnDate <= '2025-03-10' STARTPOSITION 1 MAXRESULTS 1000",
    ]);
    expect(posts()).toEqual([]);
  });

  it("ambiguous: returns every candidate for finance and posts nothing", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", [qboDeposit("10", "2025-03-04", 120.45), qboDeposit("11", "2025-03-07", 120.45)]));
    await expect(findOrCreate(client(), req())).resolves.toEqual({ kind: "ambiguous", ids: ["10", "11"] });
    expect(posts()).toEqual([]);
  });

  it("not found after the closed date: re-reads the closing date, then creates once, keyed", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("Deposit", [qboDeposit("10", "2025-03-06", 99)]))
      .mockResolvedValueOnce(prefs("2025-02-28"))
      .mockResolvedValueOnce(json({ Deposit: { Id: "77" } }));
    await expect(findOrCreate(client(), req())).resolves.toEqual({ kind: "created", id: "77" });
    expect(queries()[1]).toBe("SELECT * FROM Preferences");
    const [c] = posts();
    expect(c.url.searchParams.get("requestid")).toBe(KEY);
    expect(appKeyOf({ PrivateNote: c.body?.PrivateNote as string })).toBe(KEY);
  });

  it("creates when QuickBooks has no closing date set", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(prefs()).mockResolvedValueOnce(json({ Deposit: { Id: "78" } }));
    await expect(findOrCreate(client(), req())).resolves.toEqual({ kind: "created", id: "78" });
  });

  it("not found on or before closedThrough: closed, never created, closing date not read", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", []));
    await expect(findOrCreate(client(), req({ closedThrough: "2025-03-05" }))).resolves.toEqual({ kind: "closed" });
    expect(queries()).toHaveLength(1);
    expect(posts()).toEqual([]);
  });

  it("closed takes precedence over mayCreate false", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", []));
    await expect(findOrCreate(client(), req({ closedThrough: "2025-03-05", mayCreate: false }))).resolves.toEqual({ kind: "closed" });
  });

  it("not found and mayCreate false: needs finance, never created", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", []));
    await expect(findOrCreate(client(), req({ mayCreate: false }))).resolves.toEqual({ kind: "needs-finance" });
    expect(queries()).toHaveLength(1);
    expect(posts()).toEqual([]);
  });

  it("still matches in the closed period", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", [qboDeposit("10", "2025-03-06", 120.45)]));
    await expect(findOrCreate(client(), req({ closedThrough: "2025-03-31", mayCreate: false }))).resolves.toEqual({ kind: "found", id: "10", via: "amount", txnDate: "2025-03-06" });
  });

  it("gates on the re-read closing date when it is later than closedThrough", async () => {
    for (const close of ["2025-03-05", "2025-03-31"]) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(prefs(close));
      await expect(findOrCreate(client(), req())).resolves.toEqual({ kind: "closed" });
      expect(posts()).toEqual([]);
    }
  });

  it("retryNextRun leaves a timeout, network error or 5xx for the next run once, and nothing else", () => {
    const kind = (e: unknown) => postFailure(e).failure;
    const timeout = new KindedError("system", "QBO create Purchase failed: The operation was aborted due to timeout");
    expect(TRANSIENT_RETRIES).toBe(1);
    expect(retryNextRun(kind(timeout), 0)).toBe(true);
    expect(retryNextRun(kind(new QboRequestError("QBO create failed 503", 503, null, [])), 0)).toBe(true);
    expect(retryNextRun(kind(timeout), 1)).toBe(false);
    expect(retryNextRun(kind(new QboRequestError("QBO create failed 400", 400, null, ["2500"])), 0)).toBe(false);
    expect(retryNextRun(kind(new QboRequestError("QBO create failed 401", 401, null, [])), 0)).toBe(false);
    expect(retryNextRun(kind(new Error("boom")), 0)).toBe(false);
  });

  it("postFailure carries a refusal's fault codes and request id, and only a refusal's", () => {
    expect(postFailure(new QboRequestError("QBO create failed 400 (intuit_tid=t1)", 400, "t1", ["2500"]))).toEqual({
      error: "QBO create failed 400 (intuit_tid=t1): codes 2500", failure: "data", codes: ["2500"], requestId: "t1",
    });
    expect(postFailure(new Error("boom"))).toEqual({ error: "boom", failure: "bug" });
  });

  it("postFailure carries a refusal's fault text for the finance-only column, and postFailureError drops it", () => {
    const text = new FaultText("Invalid Reference Id: Account 99");
    const f = postFailure(new QboRequestError("QBO create failed 400 (intuit_tid=t1)", 400, "t1", ["2500"], text));
    expect(faultTextColumn(f)).toBe("Invalid Reference Id: Account 99");
    expect(f.error).not.toContain("Account 99");
    expect(JSON.stringify(f)).not.toContain("Account 99");
    expect(postFailureError(f)).not.toHaveProperty("faultText");
    expect(faultTextColumn(postFailure(new Error("boom")))).toBeNull();
  });

  it("postFailureError keeps a failure's kind, fault codes and request id", () => {
    const err = postFailureError({ error: "refused", failure: "data", codes: ["2500"], requestId: "t1" });
    expect(kindOf(err)).toBe("data");
    expect(err).toMatchObject({ message: "refused", codes: ["2500"], requestId: "t1" });
    expect(postFailureError({ error: "boom", failure: "system" })).not.toHaveProperty("requestId");
  });

  it("failed: a create that fails after the match read answered says QuickBooks answered", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("Deposit", []))
      .mockResolvedValueOnce(prefs("2025-02-28"))
      .mockResolvedValueOnce(new Response("down", { status: 503 }));
    await expect(findOrCreate(client(), req())).resolves.toMatchObject({ kind: "failed", failure: "system", answered: true, onCreate: true });
  });

  it("failed: a match read that fails does not say QuickBooks answered", async () => {
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    const result = await findOrCreate(client(), req());
    expect(result).toMatchObject({ kind: "failed", failure: "system" });
    expect(result).not.toHaveProperty("answered");
    expect(result).not.toHaveProperty("onCreate");
  });

  it("failed: a closing-date read that fails never falls through to a create", async () => {
    fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(new Response("down", { status: 503 }));
    await expect(findOrCreate(client(), req())).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/503/), failure: "system" });
    expect(posts()).toEqual([]);
  });

  it("failed: an empty or malformed Preferences read never falls through to a create", async () => {
    for (const reply of [rows("Preferences", []), prefs("06/30/2025")]) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(reply);
      await expect(findOrCreate(client(), req())).resolves.toMatchObject({ kind: "failed" });
      expect(posts()).toEqual([]);
    }
  });

  it("a create QuickBooks refuses with fault 6210 is closed, not failed", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("Deposit", []))
      .mockResolvedValueOnce(prefs())
      .mockResolvedValueOnce(json({ Fault: { Error: [{ code: "6210", Message: "closed period" }] } }, 400));
    await expect(findOrCreate(client(), req())).resolves.toEqual({ kind: "closed" });
  });

  it("failed: a QBO rejection of the create is returned, not thrown", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("Deposit", []))
      .mockResolvedValueOnce(prefs())
      .mockResolvedValueOnce(json({ Fault: { Error: [{ code: "6000" }] } }, 400));
    await expect(findOrCreate(client(), req())).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/failed 400.*codes 6000/), failure: "data", onCreate: true });
  });

  it("failed: a read error never falls through to a create", async () => {
    fetchMock.mockResolvedValueOnce(new Response("expired", { status: 401 }));
    const result = await findOrCreate(client(), req());
    expect(result).toMatchObject({ kind: "failed", error: expect.stringMatching(/401/), failure: "connection" });
    expect(result).not.toHaveProperty("onCreate");
    expect(posts()).toEqual([]);
  });

  it("failed: a TxnDate outside the window is refused before any request", async () => {
    const late: TxnWrite = { entity: "Deposit", fields: { ...deposit.fields, txnDate: "2025-03-11" } };
    await expect(findOrCreate(client(), req({ write: late }))).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/outside the match window/), failure: "bug" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("failed: an unescapable window or closed date is refused before any request", async () => {
    await expect(findOrCreate(client(), req({ window: { from: "2025-03-03' OR 1=1", to: "2025-03-10" } }))).resolves.toMatchObject({ kind: "failed" });
    await expect(findOrCreate(client(), req({ closedThrough: "2025-03-01' OR 1=1" }))).resolves.toMatchObject({ kind: "failed" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("matches Purchases on the paying account and Bills on the vendor", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("Purchase", [{ Id: "p1", TxnDate: "2025-03-05", TotalAmt: 19.99, AccountRef: { value: "99" } }, { Id: "p2", TxnDate: "2025-03-05", TotalAmt: 19.99, AccountRef: { value: "41" } }]))
      .mockResolvedValueOnce(rows("Bill", [{ Id: "b1", TxnDate: "2025-03-05", TotalAmt: 42.1, VendorRef: { value: "5" } }]));
    await expect(findOrCreate(client(), req({ write: purchase }))).resolves.toEqual({ kind: "found", id: "p2", via: "amount", txnDate: "2025-03-05" });
    await expect(findOrCreate(client(), req({ write: bill }))).resolves.toEqual({ kind: "found", id: "b1", via: "amount", txnDate: "2025-03-05" });
    expect(queries().map((q) => q.split(" ")[3])).toEqual(["Purchase", "Bill"]);
  });

  it("crash after QBO accepts: the next run finds the entry by key and posts nothing", async () => {
    // Run 1: nothing matches, QBO accepts the create, and the caller crashes before recording the id.
    fetchMock.mockResolvedValueOnce(rows("Deposit", [])).mockResolvedValueOnce(prefs()).mockResolvedValueOnce(json({ Deposit: { Id: "77" } }));
    await findOrCreate(client(), req());
    const sent = posts()[0].body as { TxnDate: string; PrivateNote: string };

    // Run 2: the windowed read returns QBO's stored copy of that entry, plus a hand entry of the same amount.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      rows("Deposit", [qboDeposit("77", sent.TxnDate, 120.45, sent.PrivateNote), qboDeposit("10", "2025-03-06", 120.45)]),
    );
    await expect(findOrCreate(client(), req())).resolves.toEqual({ kind: "found", id: "77", via: "key", txnDate: sent.TxnDate });
    expect(posts()).toEqual([]);
  });
});

describe("createVendor", () => {
  it("appends (Vendor) when a Customer holds the name", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("Customer", [{ Id: "3", DisplayName: "TEST-Pat O'Neil" }]))
      .mockResolvedValueOnce(rows("Vendor", []))
      .mockResolvedValueOnce(json({ Vendor: { Id: "40" } }));
    await expect(createVendor(client(), "Pat O'Neil", qbKey("vendor", "person-12"))).resolves.toEqual({
      kind: "created",
      id: "40",
      displayName: "TEST-Pat O'Neil (Vendor)",
    });
    expect(queries()).toEqual([
      "SELECT * FROM Customer WHERE DisplayName = 'TEST-Pat O\\'Neil'",
      "SELECT * FROM Vendor WHERE DisplayName = 'TEST-Pat O\\'Neil (Vendor)'",
    ]);
    const [c] = posts();
    expect(c.body).toEqual({ DisplayName: "TEST-Pat O'Neil (Vendor)" });
    expect(c.url.searchParams.get("requestid")).toBe("vendor:person-12");
  });

  it("keeps the name when no Customer holds it", async () => {
    fetchMock.mockResolvedValueOnce(rows("Customer", [])).mockResolvedValueOnce(rows("Vendor", [])).mockResolvedValueOnce(json({ Vendor: { Id: "41" } }));
    await expect(createVendor(client(), "Ann Lee", qbKey("v", "1"))).resolves.toEqual({ kind: "created", id: "41", displayName: "TEST-Ann Lee" });
  });

  it("returns an existing Vendor of that name as found, so a retry never creates twice", async () => {
    fetchMock.mockResolvedValueOnce(rows("Customer", [])).mockResolvedValueOnce(rows("Vendor", [{ Id: "41", DisplayName: "TEST-Ann Lee" }]));
    await expect(createVendor(client(), "Ann Lee", qbKey("v", "1"))).resolves.toEqual({ kind: "found", via: "name", id: "41", displayName: "TEST-Ann Lee" });
    expect(posts()).toEqual([]);
  });

  it("adds the sandbox prefix only when the name lacks it", async () => {
    fetchMock.mockResolvedValueOnce(rows("Customer", [])).mockResolvedValueOnce(rows("Vendor", [])).mockResolvedValueOnce(json({ Vendor: { Id: "42" } }));
    await expect(createVendor(client(), "TEST-Lumber Co", qbKey("v", "2"))).resolves.toEqual({ kind: "created", id: "42", displayName: "TEST-Lumber Co" });
    expect(posts()[0].body).toEqual({ DisplayName: "TEST-Lumber Co" });
  });

  it("rejects a control character in the name before any request", async () => {
    await expect(createVendor(client(), "Ann\nLee", qbKey("v", "1"))).rejects.toThrow(/control character/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("findOrCreateInKindJournal", () => {
  const IN_KIND_KEY = qbKey("in-kind", "receipt:42");
  const accounts = { INKIND_INCOME: "400", INKIND_CLEARING: "290", SHOPIFY_BANK: "35" };
  const jreq = (over: Partial<InKindJournalRequest> = {}): InKindJournalRequest => ({
    txnDate: "2025-03-05",
    lines: [
      { postingType: "Credit", accountId: "400", amountCents: 150_00, classId: "7" },
      { postingType: "Debit", accountId: "600", amountCents: 50_00, classId: "7", description: "Paper" },
      { postingType: "Debit", accountId: "150", amountCents: 100_00, classId: "7", description: "Lathe" },
    ],
    memo: "In-kind gift receipt 42",
    key: IN_KIND_KEY,
    window: { from: "2025-02-26", to: "2025-03-12" },
    claimedIds: new Set(),
    closedThrough: "2025-03-01",
    mayCreate: true,
    accounts,
    ...over,
  });
  const journal = (Id: string, TotalAmt: number, PrivateNote?: string) => ({ Id, TxnDate: "2025-03-05", TotalAmt, PrivateNote });

  it("credits only in-kind income and debits no books-map account, before reading QuickBooks", async () => {
    const bank = jreq().lines.map((l) => (l.accountId === "600" ? { ...l, accountId: "35" } : l));
    await expect(findOrCreateInKindJournal(client(), jreq({ lines: bank }))).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/may not debit account 35/) });
    const income = jreq().lines.map((l) => (l.accountId === "600" ? { ...l, accountId: "400" } : l));
    await expect(findOrCreateInKindJournal(client(), jreq({ lines: income }))).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/may not debit account 400/) });
    const credit = jreq().lines.map((l) => (l.postingType === "Credit" ? { ...l, accountId: "600" } : l));
    await expect(findOrCreateInKindJournal(client(), jreq({ lines: credit }))).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/may credit only in-kind income/) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an unbalanced entry, before reading QuickBooks", async () => {
    const lines = jreq().lines.map((l) => (l.accountId === "150" ? { ...l, amountCents: 99_99 } : l));
    await expect(findOrCreateInKindJournal(client(), jreq({ lines }))).resolves.toMatchObject({ kind: "failed", error: expect.stringMatching(/not balanced/) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([0, -50_00])("the client's journal create refuses a line amount of %s cents before any request", async (amountCents) => {
    const { txnDate, memo, lines } = jreq();
    const bad = lines.map((l) => ({ ...l, amountCents: asCents(l.accountId === "600" ? amountCents : l.amountCents) }));
    await expect(client()[CREATE_JOURNAL]({ txnDate, memo, lines: bad }, IN_KIND_KEY)).rejects.toThrow("QBO journal line amounts must be positive whole cents");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses while the books map has no in-kind income account, as a settings failure", async () => {
    await expect(findOrCreateInKindJournal(client(), jreq({ accounts: { SHOPIFY_BANK: "35" } }))).resolves.toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/no account for INKIND_INCOME/),
      failure: "settings",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores a hand JournalEntry of the same amount and creates one balanced, keyed entry", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("JournalEntry", [journal("20", 150)]))
      .mockResolvedValueOnce(prefs("2025-02-28"))
      .mockResolvedValueOnce(json({ JournalEntry: { Id: "88" } }));
    await expect(findOrCreateInKindJournal(client(), jreq())).resolves.toEqual({ kind: "created", id: "88" });
    expect(queries()[0]).toBe("SELECT * FROM JournalEntry WHERE TxnDate >= '2025-02-26' AND TxnDate <= '2025-03-12' STARTPOSITION 1 MAXRESULTS 1000");
    const [c] = posts();
    expect(c.url.pathname).toBe("/v3/company/123/journalentry");
    expect(c.url.searchParams.get("requestid")).toBe(IN_KIND_KEY);
    expect(c.body).toEqual({
      TxnDate: "2025-03-05",
      Line: [
        { Amount: 150, DetailType: "JournalEntryLineDetail", JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "400" }, ClassRef: { value: "7" } } },
        { Amount: 50, DetailType: "JournalEntryLineDetail", JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "600" }, ClassRef: { value: "7" } }, Description: "Paper" },
        { Amount: 100, DetailType: "JournalEntryLineDetail", JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "150" }, ClassRef: { value: "7" } }, Description: "Lathe" },
      ],
      PrivateNote: `In-kind gift receipt 42\n[checkin-test] [checkin:${IN_KIND_KEY}]`,
    });
  });

  it("finds its own entry by key and creates nothing", async () => {
    fetchMock.mockResolvedValueOnce(rows("JournalEntry", [journal("21", 150, `[checkin-test] [checkin:${IN_KIND_KEY}]`)]));
    await expect(findOrCreateInKindJournal(client(), jreq())).resolves.toEqual({ kind: "found", id: "21", via: "key", txnDate: "2025-03-05" });
    expect(posts()).toEqual([]);
  });

  it("goes through the closed-books gate: closed, and needs-finance when it may not create", async () => {
    fetchMock.mockImplementation(async () => rows("JournalEntry", []));
    await expect(findOrCreateInKindJournal(client(), jreq({ closedThrough: "2025-03-05" }))).resolves.toEqual({ kind: "closed" });
    await expect(findOrCreateInKindJournal(client(), jreq({ mayCreate: false }))).resolves.toEqual({ kind: "needs-finance" });
    expect(posts()).toEqual([]);
  });

  it("a create QuickBooks refuses as a closed period is closed", async () => {
    fetchMock
      .mockResolvedValueOnce(rows("JournalEntry", []))
      .mockResolvedValueOnce(prefs())
      .mockResolvedValueOnce(json({ Fault: { Error: [{ code: "6210" }] } }, 400));
    await expect(findOrCreateInKindJournal(client(), jreq())).resolves.toEqual({ kind: "closed" });
  });
});
