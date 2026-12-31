// QBO-06, 07, 08, 09 and 12: the reads the closed-books gate and the name lookups rely on. The sandbox
// books are closed with "Required password" at whatever date they show; the open path creates dated today.
import { describe, expect, it } from "vitest";
import { asCents } from "@checkin/money";
import { QboRequestError, appKeyOf, type TxnWrite } from "../src/client";
import { CREATE } from "../src/internal";
import type { QboPreferences } from "../src/types";
import { SANDBOX_RECOVERY, VENDORCHECK_MIN_DEPOSITS, sandboxAccounts, type SandboxAccounts } from "../src/sandboxSetup";
import { skipAfterReset } from "./reset";
import { RUN, liveClient, vendorcheckKey } from "./target";

const client = liveClient();
skipAfterReset(client);
const today = new Date().toISOString().slice(0, 10);
// Read inside each test, not in a beforeAll: a failed hook marks every test skipped, which files no issue.
let accountsRead: Promise<SandboxAccounts> | undefined;
const accounts = () => (accountsRead ??= sandboxAccounts(client));

async function deposit(txnDate: string): Promise<TxnWrite> {
  const { bank, income } = await accounts();
  return { entity: "Deposit", fields: { txnDate, depositToAccountId: bank, lines: [{ amountCents: asCents(1_00), accountId: income }], memo: "vendor check" } };
}

describe("closed books", () => {
  it("[QBO-06] Preferences reads as one row", async () => {
    const rows = await client.query<QboPreferences>("SELECT * FROM Preferences");
    expect(rows).toHaveLength(1);
  });

  it("[QBO-06] BookCloseDate reads as a date before today", async () => {
    const closeDate = await client.bookCloseDate();
    expect(closeDate).not.toBeNull();
    expect(closeDate! < today).toBe(true);
  });

  it("[QBO-07] a create dated on the close date fails with fault 6210", async () => {
    const closeDate = await client.bookCloseDate();
    expect(closeDate).not.toBeNull();
    const err = await client[CREATE](await deposit(closeDate!), vendorcheckKey(RUN, "closed")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(QboRequestError);
    expect((err as QboRequestError).codes).toContain("6210");
  });

  it("[QBO-07] a create dated today is accepted", async () => {
    const { Id } = await client[CREATE](await deposit(today), vendorcheckKey(RUN, "open"));
    expect(Id).toMatch(/^\d+$/);
  });
});

describe("created-since", () => {
  it("[QBO-08] finds a Deposit just created, by its key", async () => {
    const since = new Date(Date.now() - 60_000);
    const key = vendorcheckKey(RUN, "since");
    const { Id } = await client[CREATE](await deposit(today), key);
    const { entries } = await client.createdSince("Deposit", since);
    expect(entries.filter((d) => appKeyOf(d)?.split(" ").includes(key)).map((d) => d.Id)).toEqual([Id]);
  });

  for (const entity of ["Deposit", "Purchase", "Bill", "JournalEntry"] as const) {
    it(`[QBO-08] filters and orders ${entity} by CreateTime, oldest first`, async () => {
      const { entries } = await client.createdSince(entity, new Date("2000-01-01T00:00:00Z"));
      const times = entries.map((e) => Date.parse(e.MetaData?.CreateTime ?? ""));
      expect(times.every((t, i) => !Number.isNaN(t) && (i === 0 || times[i - 1] <= t))).toBe(true);
    });
  }
});

describe("page size", () => {
  it("[QBO-09] a query with no MAXRESULTS returns 100 rows when more exist", async () => {
    const more = await client.query<{ Id: string }>(`SELECT * FROM Deposit MAXRESULTS ${VENDORCHECK_MIN_DEPOSITS}`);
    expect(more, `the sandbox needs more than 100 Deposits: run ${SANDBOX_RECOVERY}`).toHaveLength(VENDORCHECK_MIN_DEPOSITS);
    expect(await client.query<{ Id: string }>("SELECT * FROM Deposit")).toHaveLength(100);
  });
});

describe("name lookups", () => {
  it("[QBO-12] finds a nested Class by its Parent:Child name", async (ctx) => {
    const nested = (await client.classes()).find((c) => c.FullyQualifiedName.includes(":") && c.Active !== false);
    if (!nested) return ctx.skip();
    expect((await client.classNamed(nested.FullyQualifiedName))?.Id).toBe(nested.Id);
  });

  it("[QBO-12] finds a nested account by its Parent:Child name", async (ctx) => {
    const nested = (await client.accounts()).find((a) => a.FullyQualifiedName.includes(":"));
    if (!nested) return ctx.skip();
    expect((await client.accountNamed(nested.FullyQualifiedName))?.Id).toBe(nested.Id);
  });

  it("[QBO-20] reads one account by id with the type the whole list gives", async (ctx) => {
    const [first] = await client.accounts();
    if (!first) return ctx.skip();
    expect(await client.accountById(first.Id)).toMatchObject({ Id: first.Id, AccountType: first.AccountType });
  });
});
