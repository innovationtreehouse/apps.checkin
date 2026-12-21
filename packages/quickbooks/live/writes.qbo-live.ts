// QBO-03, 04, 05, 10 and 11: what the create-only writer relies on. Every entry is keyed
// vendorcheck:<run>-<case>, carries [checkin-test], and stays in the sandbox: there is no delete path.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { QboRequestError, appKeyOf, type TxnWrite } from "../src/client";
import { TEST_NOTE_MARKER } from "../src/guard";
import { CREATE, CREATE_JOURNAL } from "../src/internal";
import { createVendor } from "../src/write";
import { VENDORCHECK_CUSTOMER as CUSTOMER, sandboxAccounts, type SandboxAccounts } from "../src/sandboxSetup";
import { skipAfterReset } from "./reset";
import { RUN, liveClient, vendorcheckKey } from "./target";

const client = liveClient();
skipAfterReset(client);
const today = new Date().toISOString().slice(0, 10);
// Read inside each test, not in a beforeAll: a failed hook marks every test skipped, which files no issue.
let accountsRead: Promise<SandboxAccounts> | undefined;
const accounts = () => (accountsRead ??= sandboxAccounts(client));
let vendorId: string;
const created: { entity: "Deposit" | "Purchase" | "Bill" | "JournalEntry"; id: string; key: string }[] = [];

async function deposit(): Promise<TxnWrite> {
  const { bank, income } = await accounts();
  return { entity: "Deposit", fields: { txnDate: today, depositToAccountId: bank, lines: [{ amountCents: 1_00, accountId: income }], memo: "vendor check" } };
}

describe("idempotency key", () => {
  it("[QBO-03] a create replayed with the same requestid returns the first entity", async () => {
    const key = vendorcheckKey(RUN, "replay");
    const first = await client[CREATE](await deposit(), key);
    const again = await client[CREATE](await deposit(), key);
    expect(again.Id).toBe(first.Id);
    created.push({ entity: "Deposit", id: first.Id, key });
  });

  // A refused requestid creates nothing, so walking down from 48 (the longest key qbKey builds) adds one Deposit at most.
  it("[QBO-04] the longest accepted requestid is 48 characters", async () => {
    let longest: number | undefined;
    for (let length = 48; length > "vendorcheck:".length + RUN.length + "-max-".length && longest === undefined; length--) {
      const key = vendorcheckKey(RUN, "max-".padEnd(length - "vendorcheck:".length - RUN.length - 1, "x"));
      expect(key).toHaveLength(length);
      try {
        const { Id } = await client[CREATE](await deposit(), key);
        created.push({ entity: "Deposit", id: Id, key });
        longest = length;
      } catch (err) {
        if (!(err instanceof QboRequestError && err.status === 400 && err.codes.includes("6000"))) throw err;
      }
    }
    expect(longest, `longest accepted requestid: ${longest ?? "none"} characters`).toBe(48);
  });

  it("[QBO-04] a 48-character hashed-form requestid, with two colons, is accepted", async () => {
    const hex = createHash("sha256").update(`${RUN}-hashed48`).digest("hex");
    const key = `vendorcheck:h:${hex}`.slice(0, 48);
    const { Id } = await client[CREATE](await deposit(), key);
    expect(Id).toMatch(/^\d+$/);
    created.push({ entity: "Deposit", id: Id, key });
  });
});

describe("writable bodies", () => {
  it("[QBO-10] a Vendor body is accepted", async () => {
    const { Id } = await client[CREATE]({ entity: "Vendor", fields: { displayName: `TEST-Vendorcheck ${RUN}` } }, vendorcheckKey(RUN, "vendor"));
    expect(Id).toMatch(/^\d+$/);
    vendorId = Id;
  });

  it("[QBO-10] a Deposit body is accepted", async () => {
    const key = vendorcheckKey(RUN, "deposit");
    const { Id } = await client[CREATE](await deposit(), key);
    created.push({ entity: "Deposit", id: Id, key });
  });

  it("[QBO-10] a Cash Purchase body is accepted", async () => {
    const a = await accounts();
    const key = vendorcheckKey(RUN, "purchase");
    const { Id } = await client[CREATE](
      {
        entity: "Purchase",
        fields: { txnDate: today, paymentType: "Cash", accountId: a.bank, vendorId, lines: [{ amountCents: 2_00, accountId: a.expense }], memo: "vendor check" },
      },
      key,
    );
    created.push({ entity: "Purchase", id: Id, key });
  });

  it("[QBO-10] a Bill body is accepted", async () => {
    const a = await accounts();
    const key = vendorcheckKey(RUN, "bill");
    const { Id } = await client[CREATE](
      { entity: "Bill", fields: { txnDate: today, vendorId, lines: [{ amountCents: 3_00, accountId: a.expense }], memo: "vendor check" } },
      key,
    );
    created.push({ entity: "Bill", id: Id, key });
  });

  it("[QBO-10] a balanced JournalEntry body is accepted", async () => {
    const a = await accounts();
    const key = vendorcheckKey(RUN, "journal");
    const { Id } = await client[CREATE_JOURNAL](
      {
        txnDate: today,
        memo: "vendor check",
        lines: [
          { postingType: "Debit", amountCents: 4_00, accountId: a.expense },
          { postingType: "Credit", amountCents: 4_00, accountId: a.income },
        ],
      },
      key,
    );
    created.push({ entity: "JournalEntry", id: Id, key });
  });
});

describe("key marker", () => {
  const readers = {
    Deposit: (ids: string[]) => client.depositsByIds(ids),
    Purchase: (ids: string[]) => client.purchasesByIds(ids),
    Bill: (ids: string[]) => client.billsByIds(ids),
    JournalEntry: (ids: string[]) => client.journalEntriesByIds(ids),
  };
  for (const entity of ["Deposit", "Purchase", "Bill", "JournalEntry"] as const) {
    it(`[QBO-05] ${entity} PrivateNote keeps the [checkin:<key>] marker verbatim`, async () => {
      const mine = created.filter((c) => c.entity === entity);
      expect(mine.length).toBeGreaterThan(0);
      const read = await readers[entity](mine.map((c) => c.id));
      for (const c of mine) {
        const entry = read.find((r) => r.Id === c.id);
        expect(entry?.PrivateNote).toContain(`${TEST_NOTE_MARKER} [checkin:${c.key}]`);
        expect(entry && appKeyOf(entry)).toBe(c.key);
      }
    });
  }
});

describe("vendor names", () => {
  it("[QBO-11] a Vendor named as a Customer is refused", async () => {
    expect(await client.customerNamed(CUSTOMER), `the sandbox needs the Customer ${CUSTOMER}`).not.toBeNull();
    const err = await client[CREATE]({ entity: "Vendor", fields: { displayName: CUSTOMER } }, vendorcheckKey(RUN, "clash")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(QboRequestError);
    expect((err as QboRequestError).status).toBe(400);
  });

  it('[QBO-11] createVendor adds " (Vendor)" to that name', async () => {
    const res = await createVendor(client, "Vendorcheck Customer", vendorcheckKey(RUN, "suffix"));
    expect(res.displayName).toBe(`${CUSTOMER} (Vendor)`);
  });
});
