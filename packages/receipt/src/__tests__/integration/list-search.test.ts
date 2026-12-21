/** The org-wide receipt list's search and paging, as the All receipts page asks for them. */
import type { ReceiptState } from "@checkin/receipt-types";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { parseListFilter } from "../../lib/listFilter";
import { receiptService } from "../../services/receiptService";
import { describeDb, unsealed } from "../helpers/db";
import { ALICE, TEST_ORG_ID, clearAll, configure } from "../helpers/setup";

const OTHER_ORG_ID = "00000000-0000-0000-0000-000000000099";

interface Made {
  retailer: string;
  receiptDate: string;
  cents: number;
  state?: ReceiptState;
  intakeSource?: string;
  uploadedAt: Date;
  orgId?: string;
}

async function make(r: Made): Promise<string> {
  const id = randomUUID();
  const orgId = r.orgId ?? TEST_ORG_ID;
  const state = r.state ?? "financial_review";
  await unsealed().receipt.create({
    data: {
      id,
      orgId,
      uploadedByUserId: ALICE.id,
      fileHash: randomUUID(),
      mimeType: "text/plain",
      uploadedAt: r.uploadedAt,
      intakeSource: r.intakeSource ?? "upload",
      details: { create: { orgId, state, stage: state, retailer: r.retailer, receiptDate: r.receiptDate, receiptTotalCents: r.cents } },
    },
  });
  return id;
}

const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const search = async (query: string) => (await receiptService.list(parseListFilter(new URLSearchParams(query)))).map((r) => r.retailer);

beforeEach(async () => {
  await clearAll();
  configure();
  await make({ retailer: "Acme Hardware", receiptDate: "2026-01-05", cents: 1_000, uploadedAt: day(5) });
  await make({ retailer: "acme lumber", receiptDate: "2026-02-10", cents: 25_000, state: "receipt_finalized", uploadedAt: day(6) });
  await make({ retailer: "Bolt Supply", receiptDate: "2025-11-20", cents: 4_999, state: "receipt_finalized", intakeSource: "import", uploadedAt: day(7) });
  await make({ retailer: "Acme Other Org", receiptDate: "2026-01-05", cents: 1_000, uploadedAt: day(8), orgId: OTHER_ORG_ID });
});

describeDb("receipt list search", () => {
  it("lists every receipt of the org, imported ones included, with no filter", async () => {
    expect(await search("")).toEqual(["Acme Hardware", "acme lumber", "Bolt Supply"]);
  });

  it("narrows by a case-blind retailer substring", async () => {
    expect(await search("retailer=ACME")).toEqual(["Acme Hardware", "acme lumber"]);
  });

  it("narrows by receipt date, both ends inclusive", async () => {
    expect(await search("from=2026-01-05")).toEqual(["Acme Hardware", "acme lumber"]);
    expect(await search("to=2026-01-05")).toEqual(["Acme Hardware", "Bolt Supply"]);
    expect(await search("from=2026-01-01&to=2026-01-31")).toEqual(["Acme Hardware"]);
  });

  it("narrows by total, both ends inclusive", async () => {
    expect(await search("minCents=4999")).toEqual(["acme lumber", "Bolt Supply"]);
    expect(await search("maxCents=4999")).toEqual(["Acme Hardware", "Bolt Supply"]);
    expect(await search("minCents=1001&maxCents=4999")).toEqual(["Bolt Supply"]);
  });

  it("narrows by state, and combines filters", async () => {
    expect(await search("state=receipt_finalized")).toEqual(["acme lumber", "Bolt Supply"]);
    expect(await search("state=receipt_finalized&retailer=acme")).toEqual(["acme lumber"]);
  });

  it("pages newest upload first", async () => {
    expect(await search("page=1&limit=2")).toEqual(["Bolt Supply", "acme lumber"]);
    expect(await search("page=2&limit=2")).toEqual(["Acme Hardware"]);
    expect(await search("page=3&limit=2")).toEqual([]);
    expect(await search("retailer=acme&page=1&limit=1")).toEqual(["acme lumber"]);
  });
});
