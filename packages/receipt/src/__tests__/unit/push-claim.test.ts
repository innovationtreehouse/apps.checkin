import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db";
import { sendDonorSync } from "../../lib/donor-sync";
import { pushReceipt } from "../../lib/receipt-flow";
import { audit, recordFailure } from "../../repositories/receipt";

const ingestReceipt = vi.fn();
const tx = { $executeRaw: vi.fn(), receipt: { findFirst: vi.fn(), update: vi.fn() } };

vi.mock("../../db", () => ({ db: { $transaction: vi.fn() } }));
vi.mock("../../lib/donor-sync", () => ({ sendDonorSync: vi.fn() }));
vi.mock("../../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime")>()),
  getOrgId: vi.fn().mockResolvedValue("org-1"),
  ports: () => ({ receiptSink: { ingestReceipt } }),
}));
vi.mock("../../repositories/receipt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../repositories/receipt")>()),
  audit: vi.fn(),
  recordFailure: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.$transaction).mockImplementation(((work: (t: typeof tx) => unknown) => work(tx)) as never);
});

describe("a push that finds the receipt already delivered under its lock", () => {
  it("answers true and sends, syncs and audits nothing", async () => {
    tx.receipt.findFirst.mockResolvedValue({ pushedAt: new Date(), details: { state: "receipt_finalized" } });

    expect(await pushReceipt("r-1", null)).toBe(true);

    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.receipt.findFirst.mock.invocationCallOrder[0]);
    expect(sendDonorSync).not.toHaveBeenCalled();
    expect(ingestReceipt).not.toHaveBeenCalled();
    expect(tx.receipt.update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
  });
});
