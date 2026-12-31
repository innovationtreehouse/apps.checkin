import { inspect } from "node:util";
import { kindOf } from "@checkin/component-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_WINDOW_DAYS, MINOR_VERSION, QboRequestError, QuickBooksClient, assertRealmAllowed, qboDate, qboRealmFromEnv, qboString } from "../client";
import { FAULT_TEXT_REDACTED } from "../faultText";
import { Pacer } from "../pacer";
import type { AccessTokenSource } from "../types";

const tokens: AccessTokenSource = { current: async () => "tok" };
const sandbox = { env: "sandbox" as const, realmId: "123" };

let fetchMock: ReturnType<typeof vi.fn>;
const sql = (call: number): string => new URL(fetchMock.mock.calls[call][0] as string).searchParams.get("query")!;
const respond = (entity: string, rows: unknown[]) =>
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ QueryResponse: { [entity]: rows } }), { headers: { intuit_tid: "tid-1" } }),
  );

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("query literals", () => {
  it("escapes quotes and backslashes", () => {
    expect(qboString("Bob's")).toBe("'Bob\\'s'");
    expect(qboString("a\\' OR '1'='1")).toBe("'a\\\\\\' OR \\'1\\'=\\'1'");
  });
  it("rejects control characters", () => {
    expect(() => qboString("a\nb")).toThrow(/control character/);
    expect(() => qboString("a\u0000")).toThrow(/control character/);
  });
  it("accepts only real YYYY-MM-DD dates", () => {
    expect(qboDate("2024-02-29")).toBe("'2024-02-29'");
    for (const bad of ["2023-02-29", "2024-13-01", "2024-1-01", "2024-01-01' OR 1=1", "", "0050-01-01"]) {
      expect(() => qboDate(bad)).toThrow(/Invalid QBO date/);
    }
  });
});

describe("realm guard", () => {
  it("allows production only when CHECKIN_ENV=prod", () => {
    const prod = { env: "production" as const, realmId: "9" };
    for (const env of [undefined, "", "dev", "local", "stg", "PROD"]) {
      vi.stubEnv("CHECKIN_ENV", env);
      expect(() => new QuickBooksClient(tokens, prod)).toThrow(/CHECKIN_ENV=prod/);
    }
    vi.stubEnv("CHECKIN_ENV", "prod");
    expect(() => new QuickBooksClient(tokens, prod)).not.toThrow();
  });
  it("allows sandbox anywhere", () => {
    vi.stubEnv("CHECKIN_ENV", "dev");
    expect(() => assertRealmAllowed(sandbox)).not.toThrow();
  });
  it("rejects a non-numeric realmId", () => {
    expect(() => assertRealmAllowed({ env: "sandbox", realmId: "1/../2" })).toThrow(/numeric/);
  });
  it("reads the realm from env and applies the guard", () => {
    vi.stubEnv("QBO_REALM_ID", "77");
    vi.stubEnv("QBO_ENVIRONMENT", "production");
    vi.stubEnv("CHECKIN_ENV", "dev");
    expect(() => qboRealmFromEnv()).toThrow(/CHECKIN_ENV=prod/);
    vi.stubEnv("CHECKIN_ENV", "prod");
    expect(qboRealmFromEnv()).toEqual({ env: "production", realmId: "77" });
    vi.stubEnv("QBO_ENVIRONMENT", "prodution");
    expect(() => qboRealmFromEnv()).toThrow(/sandbox or production/);
  });
});

describe("QuickBooksClient", () => {
  it("sends the source's token to the realm's host and never refreshes", async () => {
    const current = vi.fn(async () => "abc");
    respond("Deposit", []);
    await new QuickBooksClient({ current }, sandbox).depositsBetween("2025-01-01", "2025-01-08");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url.startsWith("https://sandbox-quickbooks.api.intuit.com/v3/company/123/query?")).toBe(true);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer abc");
    expect(current).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces an HTTP error with the intuit_tid", async () => {
    fetchMock.mockResolvedValueOnce(new Response("expired", { status: 401, headers: { intuit_tid: "t9" } }));
    await expect(new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-01-02")).rejects.toThrow(
      /401 \(intuit_tid=t9\)/,
    );
  });

  it("names each failed request's own intuit_tid while another request answers meanwhile", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowFault = new ReadableStream<Uint8Array>({
      async start(c) {
        await gate;
        c.enqueue(new TextEncoder().encode("bad"));
        c.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(slowFault, { status: 400, headers: { intuit_tid: "tid-a" } }));
    respond("Customer", []);
    const client = new QuickBooksClient(tokens, sandbox, new Pacer({ perSecond: 100 }));
    const failing = client.query("SELECT * FROM Customer");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await client.query("SELECT * FROM Customer");
    release();
    await expect(failing).rejects.toThrow(/intuit_tid=tid-a/);
  });

  it("names the Preferences read's own intuit_tid when it returns nothing", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ QueryResponse: {} }), { headers: { intuit_tid: "tid-p" } }));
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).rejects.toThrow(/intuit_tid=tid-p/);
  });

  it.each([
    [401, "connection"],
    [403, "connection"],
    [500, "system"],
    [503, "system"],
    [400, "data"],
    [404, "data"],
  ] as const)("sorts a %i as %s, carrying the status and request id", async (status, kind) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response("", { status, headers: { intuit_tid: "t9" } }));
    const err = await new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-01-02").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QboRequestError);
    expect(err).toMatchObject({ status, requestId: "t9" });
    expect(kindOf(err)).toBe(kind);
  });

  it("holds a Fault body's text as a FaultText that no message, log line, JSON or inspect shows", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const words = "Duplicate Name Exists Error: The name supplied already exists. : Jane Donor";
    const body = { Fault: { Error: [{ code: "6240", Message: "Duplicate Name Exists Error", Detail: "The name supplied already exists. : Jane Donor" }] } };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 400, headers: { intuit_tid: "t9" } }));
    const err = await new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-01-02").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QboRequestError);
    const failure = err as QboRequestError;
    expect(failure.codes).toEqual(["6240"]);
    expect(failure.faultText?.reveal()).toBe(words);
    const printed = [failure.message, String(err), JSON.stringify(err), JSON.stringify({ ...failure }), inspect(err, { depth: 5 }), inspect(warn.mock.calls, { depth: 5 })];
    for (const out of printed) expect(out).not.toContain("Jane Donor");
    expect(inspect(err)).toContain(FAULT_TEXT_REDACTED);
  });

  it("carries no FaultText when the Fault body has no words", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ Fault: { Error: [{ code: "6000" }] } }), { status: 400 }));
    const err = (await new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-01-02").catch((e: unknown) => e)) as QboRequestError;
    expect(err.codes).toEqual(["6000"]);
    expect(err.faultText).toBeNull();
  });

  it.each([
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    new TypeError("fetch failed"),
  ])("sorts a request that got no answer (%s) as system", async (thrown) => {
    fetchMock.mockRejectedValueOnce(thrown);
    const err = await new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-01-02").catch((e: unknown) => e);
    expect(kindOf(err)).toBe("system");
    expect(String(err)).toContain(thrown.message);
  });

  /** A 200 whose body sends `part`, then fails with `error`. */
  const brokenOff = (part: string, error: Error) => {
    let sent = false;
    const body = new ReadableStream({
      pull(c) {
        if (sent) return c.error(error);
        sent = true;
        c.enqueue(new TextEncoder().encode(part));
      },
    });
    return new Response(body, { headers: { intuit_tid: "tid-b" } });
  };

  it.each([
    new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    new TypeError("terminated"),
  ])("sorts a 200 whose body breaks off (%s) as system, keeping the cause and sending once", async (thrown) => {
    fetchMock.mockResolvedValueOnce(brokenOff('{"QueryResponse":{"Bill":[{"PrivateNote":"Jane Donor', thrown));
    const err = await new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-01-02").catch((e: unknown) => e);
    expect(kindOf(err)).toBe("system");
    expect(String(err)).toMatch(/QBO query .*intuit_tid=tid-b/);
    expect(String(err)).toContain(thrown.message);
    expect((err as Error).cause).toBe(thrown);
    expect(inspect(err, { depth: 5 })).not.toContain("Jane");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["Jane Donor", "<html>Jane Donor</html>", '{"PrivateNote":"Jane Donor', ""])("sorts a 200 whose body is not JSON (%j) as system, showing none of it and sending once", async (body) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { headers: { intuit_tid: "tid-b" } }));
    const err = await new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-01-02").catch((e: unknown) => e);
    expect(kindOf(err)).toBe("system");
    expect(String(err)).toMatch(/QBO query .*intuit_tid=tid-b.*not JSON/);
    expect(inspect(err, { depth: 5 })).not.toContain("Jane");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["purchasesBetween", "Purchase"],
    ["billsBetween", "Bill"],
    ["billPaymentsBetween", "BillPayment"],
    ["depositsBetween", "Deposit"],
  ] as const)("%s queries %s inside the window", async (method, entity) => {
    respond(entity, [{ Id: "1" }]);
    const client = new QuickBooksClient(tokens, sandbox);
    await expect(client[method]("2025-03-01", "2025-03-08")).resolves.toEqual([{ Id: "1" }]);
    expect(sql(0)).toBe(
      `SELECT * FROM ${entity} WHERE TxnDate >= '2025-03-01' AND TxnDate <= '2025-03-08' STARTPOSITION 1 MAXRESULTS 1000`,
    );
  });

  it("accepts a window of exactly MAX_WINDOW_DAYS", async () => {
    respond("Bill", []);
    // 2025-01-01..2025-04-03 inclusive is 93 days; one more day is refused
    expect(MAX_WINDOW_DAYS).toBe(93);
    await expect(new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-04-03")).resolves.toEqual([]);
    await expect(new QuickBooksClient(tokens, sandbox).billsBetween("2025-01-01", "2025-04-04")).rejects.toThrow(/94 days/);
  });

  it("pages until a short page", async () => {
    respond("Deposit", Array.from({ length: 1000 }, (_, i) => ({ Id: String(i) })));
    respond("Deposit", [{ Id: "x" }]);
    const rows = await new QuickBooksClient(tokens, sandbox).depositsBetween("2025-01-01", "2025-01-31");
    expect(rows).toHaveLength(1001);
    expect(sql(1)).toMatch(/STARTPOSITION 1001 MAXRESULTS 1000$/);
  });

  it("rejects a bad or reversed window before any request", async () => {
    const client = new QuickBooksClient(tokens, sandbox);
    await expect(client.depositsBetween("2025-01-01' OR ''='", "2025-01-02")).rejects.toThrow(/Invalid QBO date/);
    await expect(client.purchasesBetween("2025-02-01", "2025-01-01")).rejects.toThrow(/reversed/);
    await expect(client.billPaymentsBetween("2024-01-01", "2025-01-01")).rejects.toThrow(/limit is 93/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("looks up accounts and classes by FullyQualifiedName, vendors by DisplayName", async () => {
    const client = new QuickBooksClient(tokens, sandbox);
    const acct = { Id: "1", Name: "Kid's Fund", FullyQualifiedName: "Programs:Kid's Fund" };
    respond("Account", [acct]);
    respond("Class", [{ Id: "2", Name: "Robotics", FullyQualifiedName: "Robotics" }]);
    respond("Vendor", [{ Id: "3", DisplayName: "O'Reilly" }]);
    respond("Vendor", []);
    await expect(client.accountNamed("Programs:Kid's Fund")).resolves.toEqual(acct);
    await expect(client.classNamed("Robotics")).resolves.toMatchObject({ Id: "2" });
    await expect(client.vendorNamed("O'Reilly")).resolves.toEqual({ Id: "3", DisplayName: "O'Reilly" });
    await expect(client.vendorNamed("Nobody")).resolves.toBeNull();
    expect(sql(0)).toBe("SELECT * FROM Account WHERE FullyQualifiedName = 'Programs:Kid\\'s Fund'");
    expect(sql(1)).toBe("SELECT * FROM Class WHERE FullyQualifiedName = 'Robotics'");
    expect(sql(2)).toBe("SELECT * FROM Vendor WHERE DisplayName = 'O\\'Reilly'");
  });

  it("reads one active account by id, and asks nothing for an id QuickBooks cannot hold", async () => {
    const client = new QuickBooksClient(tokens, sandbox);
    const card = { Id: "41", Name: "Card", FullyQualifiedName: "Card", AccountType: "Credit Card" };
    respond("Account", [card]);
    respond("Account", []);
    await expect(client.accountById("41")).resolves.toEqual(card);
    await expect(client.accountById("42")).resolves.toBeNull();
    await expect(client.accountById("4' OR Id > '0")).resolves.toBeNull();
    expect(sql(0)).toBe("SELECT * FROM Account WHERE Id = '41' AND Active = true");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("searches Vendors by part of their DisplayName and reads one by id", async () => {
    const client = new QuickBooksClient(tokens, sandbox);
    respond("Vendor", [{ Id: "3", DisplayName: "Pat O'Neil" }]);
    respond("Vendor", [{ Id: "3", DisplayName: "Pat O'Neil" }]);
    respond("Vendor", []);
    await expect(client.vendorsMatching("O'Ne%")).resolves.toEqual([{ Id: "3", DisplayName: "Pat O'Neil" }]);
    await expect(client.vendorById("3")).resolves.toMatchObject({ Id: "3" });
    await expect(client.vendorById("4")).resolves.toBeNull();
    expect(sql(0)).toBe("SELECT * FROM Vendor WHERE DisplayName LIKE '%O\\'Ne%' MAXRESULTS 20");
    expect(sql(1)).toBe("SELECT * FROM Vendor WHERE Id IN ('3') MAXRESULTS 1");
  });

  it("reads a Bill's Balance and LinkedTxn so a caller can tell it was paid", async () => {
    const bill = { Id: "7", TxnDate: "2025-03-01", TotalAmt: 50, Balance: 0, LinkedTxn: [{ TxnId: "90", TxnType: "BillPayment" }] };
    respond("Bill", [bill]);
    await expect(new QuickBooksClient(tokens, sandbox).billsBetween("2025-03-01", "2025-03-01")).resolves.toEqual([bill]);
  });

  it("reads BillPayments by id, escaping every id", async () => {
    const client = new QuickBooksClient(tokens, sandbox);
    respond("BillPayment", [{ Id: "90", TxnDate: "2025-04-02", TotalAmt: 50 }]);
    await expect(client.billPaymentsByIds(["90", "9' OR Id > '0"])).resolves.toEqual([{ Id: "90", TxnDate: "2025-04-02", TotalAmt: 50 }]);
    expect(sql(0)).toBe("SELECT * FROM BillPayment WHERE Id IN ('90', '9\\' OR Id > \\'0') MAXRESULTS 2");
  });

  it.each([
    ["billsByIds", "Bill"],
    ["purchasesByIds", "Purchase"],
    ["depositsByIds", "Deposit"],
    ["journalEntriesByIds", "JournalEntry"],
  ] as const)("%s looks %s rows up by escaped id", async (method, entity) => {
    const client = new QuickBooksClient(tokens, sandbox);
    respond(entity, [{ Id: "7", TxnDate: "2025-04-01", TotalAmt: 5 }]);
    await expect(client[method](["7", "x'y"])).resolves.toEqual([{ Id: "7", TxnDate: "2025-04-01", TotalAmt: 5 }]);
    expect(sql(0)).toBe(`SELECT * FROM ${entity} WHERE Id IN ('7', 'x\\'y') MAXRESULTS 2`);
    await expect(client[method]([])).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([101, 1000])("returns all %i rows of an id lookup from a QuickBooks that defaults to 100 rows", async (count) => {
    const ids = Array.from({ length: count }, (_, i) => String(i));
    fetchMock.mockImplementationOnce(async (url: string) => {
      const query = new URL(url).searchParams.get("query")!;
      const limit = Number(/MAXRESULTS (\d+)$/.exec(query)?.[1] ?? 100);
      return new Response(JSON.stringify({ QueryResponse: { Bill: ids.slice(0, limit).map((Id) => ({ Id })) } }));
    });
    await expect(new QuickBooksClient(tokens, sandbox).billsByIds(ids)).resolves.toHaveLength(count);
  });

  it("reads no BillPayments for no ids and refuses more than a page of ids", async () => {
    const client = new QuickBooksClient(tokens, sandbox);
    await expect(client.billPaymentsByIds([])).resolves.toEqual([]);
    await expect(client.billPaymentsByIds(Array.from({ length: 1001 }, (_, i) => String(i)))).rejects.toThrow(/at most 1000/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["accounts", "Account", ""],
    ["classes", "Class", " WHERE Active IN (true, false)"],
    ["vendors", "Vendor", ""],
  ] as const)("%s pages the %s list", async (method, entity, filter) => {
    respond(entity, [{ Id: "1" }]);
    await expect(new QuickBooksClient(tokens, sandbox)[method]()).resolves.toEqual([{ Id: "1" }]);
    expect(sql(0)).toBe(`SELECT * FROM ${entity}${filter} STARTPOSITION 1 MAXRESULTS 1000`);
  });
});

describe("query minor version", () => {
  const minor = (call: number) => new URL(fetchMock.mock.calls[call][0] as string).searchParams.get("minorversion");
  it("sends MINOR_VERSION", async () => {
    respond("Preferences", [{}]);
    await new QuickBooksClient(tokens, sandbox).query("SELECT * FROM Preferences");
    expect(minor(0)).toBe(MINOR_VERSION);
  });
});

describe("bookCloseDate", () => {
  it("reads AccountingInfoPrefs.BookCloseDate from Preferences", async () => {
    respond("Preferences", [{ AccountingInfoPrefs: { BookCloseDate: "2026-06-30" } }]);
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).resolves.toBe("2026-06-30");
    expect(sql(0)).toBe("SELECT * FROM Preferences");
  });

  it("is null when no closing date is set, absent, null or empty", async () => {
    respond("Preferences", [{ AccountingInfoPrefs: {} }]);
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).resolves.toBeNull();
    respond("Preferences", [{ AccountingInfoPrefs: { BookCloseDate: "" } }]);
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).resolves.toBeNull();
    respond("Preferences", [{ AccountingInfoPrefs: { BookCloseDate: null } }]);
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).resolves.toBeNull();
    respond("Preferences", [{}]);
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).resolves.toBeNull();
  });

  it("throws on an empty read or a malformed date, never answering null", async () => {
    respond("Preferences", []);
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).rejects.toThrow(/returned nothing/);
    respond("Preferences", [{ AccountingInfoPrefs: { BookCloseDate: "06/30/2026" } }]);
    await expect(new QuickBooksClient(tokens, sandbox).bookCloseDate()).rejects.toThrow(/Invalid QBO date/);
  });
});

describe("createdSince", () => {
  const minute = (page: number) => `2026-10-02T00:${String(page).padStart(2, "0")}:00Z`;
  const pageOf = (page: number, length = 1000) => Array.from({ length }, (_, i) => ({ Id: `${page}-${i}`, MetaData: { CreateTime: minute(page) } }));

  /** Answers created-since queries from `rows` the way QuickBooks does, with ties in an order that can change between reads. */
  const serve = (rows: { Id: string; MetaData: { CreateTime: string } }[], afterRead: (read: number) => void = () => {}) => {
    let read = 0;
    fetchMock.mockImplementation(async (url: string) => {
      const m = /CreateTime >= '([^']+)' ORDERBY MetaData\.CreateTime STARTPOSITION (\d+) MAXRESULTS (\d+)/.exec(new URL(url).searchParams.get("query")!)!;
      const tieOrder = read % 2 ? -1 : 1;
      const list = rows
        .filter((r) => Date.parse(r.MetaData.CreateTime) >= Date.parse(m[1]))
        .sort((a, b) => Date.parse(a.MetaData.CreateTime) - Date.parse(b.MetaData.CreateTime) || tieOrder * a.Id.localeCompare(b.Id))
        .slice(Number(m[2]) - 1, Number(m[2]) - 1 + Number(m[3]));
      afterRead(++read);
      return new Response(JSON.stringify({ QueryResponse: { Bill: list } }));
    });
  };
  const second = (i: number) => new Date(Date.UTC(2026, 9, 2) + i * 1000).toISOString().replace(".000", "");

  it("reads oldest first from an hour before the time, flooring to the second", async () => {
    respond("Deposit", [{ Id: "1" }]);
    const got = await new QuickBooksClient(tokens, sandbox).createdSince("Deposit", new Date("2026-10-01T12:34:56.789Z"));
    expect(got).toEqual({ entries: [{ Id: "1" }], full: false });
    expect(sql(0)).toBe("SELECT * FROM Deposit WHERE MetaData.CreateTime >= '2026-10-01T11:34:56Z' ORDERBY MetaData.CreateTime STARTPOSITION 1 MAXRESULTS 1000");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads past a full page to the last one", async () => {
    respond("Bill", pageOf(1));
    respond("Bill", pageOf(2, 1));
    const got = await new QuickBooksClient(tokens, sandbox).createdSince("Bill", new Date("2026-10-01T00:00:00Z"));
    expect(got.entries).toHaveLength(1001);
    expect(got.full).toBe(false);
    expect(sql(1)).toBe(`SELECT * FROM Bill WHERE MetaData.CreateTime >= '${minute(1)}' ORDERBY MetaData.CreateTime STARTPOSITION 1 MAXRESULTS 1000`);
  });

  it("starts the next page at the last row's CreateTime in UTC, whatever offset QuickBooks reports", async () => {
    respond("Bill", Array.from({ length: 1000 }, (_, i) => ({ Id: `${i}`, MetaData: { CreateTime: "2026-10-02T05:00:00-07:00" } })));
    respond("Bill", []);
    await new QuickBooksClient(tokens, sandbox).createdSince("Bill", new Date("2026-10-01T00:00:00Z"));
    expect(sql(1)).toContain(">= '2026-10-02T12:00:00Z'");
  });

  it("skips nothing when an earlier entry is deleted mid-read", async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => ({ Id: `${i}`, MetaData: { CreateTime: second(i) } }));
    serve(rows, (read) => {
      if (read === 1) rows.splice(0, 1);
    });
    const got = await new QuickBooksClient(tokens, sandbox).createdSince("Bill", new Date("2026-10-01T00:00:00Z"));
    expect(new Set(got.entries.map((e) => e.Id)).size).toBe(1500);
    expect(got.full).toBe(false);
  });

  it("skips nothing when a CreateTime tie spans a page edge, and returns the tied entries once", async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => ({ Id: String(i).padStart(4, "0"), MetaData: { CreateTime: second(i >= 990 && i < 1010 ? 990 : i) } }));
    serve(rows);
    const got = await new QuickBooksClient(tokens, sandbox).createdSince("Bill", new Date("2026-10-01T00:00:00Z"));
    expect(got.entries).toHaveLength(1500);
    expect(new Set(got.entries.map((e) => e.Id)).size).toBe(1500);
    expect(got.full).toBe(false);
  });

  it("signals unsure, without looping, when a CreateTime tie is wider than a page", async () => {
    serve(Array.from({ length: 1200 }, (_, i) => ({ Id: `${i}`, MetaData: { CreateTime: second(0) } })));
    const got = await new QuickBooksClient(tokens, sandbox).createdSince("Bill", new Date("2026-10-01T00:00:00Z"));
    expect(got.full).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("signals unsure when a full page's last row has no usable CreateTime", async () => {
    for (const metaData of [undefined, { CreateTime: "nope" }]) {
      fetchMock.mockClear();
      respond("Bill", Array.from({ length: 1000 }, (_, i) => ({ Id: `${i}`, MetaData: metaData })));
      const got = await new QuickBooksClient(tokens, sandbox).createdSince("Bill", new Date("2026-10-01T00:00:00Z"));
      expect(got.full).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("returns an entry once when two pages both carry it", async () => {
    respond("Bill", pageOf(1));
    respond("Bill", [{ Id: "1-999" }]);
    const got = await new QuickBooksClient(tokens, sandbox).createdSince("Bill", new Date("2026-10-01T00:00:00Z"));
    expect(got.entries).toHaveLength(1000);
  });

  it("stops at the page cap and signals that more entries may exist", async () => {
    for (let page = 1; page <= 10; page++) respond("Purchase", pageOf(page));
    const got = await new QuickBooksClient(tokens, sandbox).createdSince("Purchase", new Date("2026-10-01T00:00:00Z"));
    expect(got.entries).toHaveLength(10_000);
    expect(got.full).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it("rejects an invalid time before any request", async () => {
    await expect(new QuickBooksClient(tokens, sandbox).createdSince("Purchase", new Date("nope"))).rejects.toThrow(/valid time/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
