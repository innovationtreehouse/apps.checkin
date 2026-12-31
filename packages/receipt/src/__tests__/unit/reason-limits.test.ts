import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReceiptRouteCtx } from "../../contract";
import { db } from "../../db";
import { reasonError } from "../../lib/reasonLimits";
import { reject } from "../../routes/receipts";
import { ports } from "../../runtime";
import { mailQueueService } from "../../services/mailQueueService";
import { receiptService } from "../../services/receiptService";

vi.mock("../../db", () => ({ db: { $transaction: vi.fn(), receipt: { findFirst: vi.fn() } } }));
vi.mock("../../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime")>()),
  requireActor: vi.fn().mockResolvedValue({ id: 7 }),
  getOrgId: vi.fn().mockResolvedValue("org-1"),
  ports: vi.fn(),
}));

const noItem = { receiptMailItem: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) } };

const ctx = (reason: string): ReceiptRouteCtx => ({
  req: new Request("http://test/", { method: "POST", body: JSON.stringify({ reason }) }),
  params: { id: "r-1" },
  access: "finance",
  financeActorId: 7,
  submitterActorId: null,
});

beforeEach(() => {
  vi.mocked(db.receipt.findFirst).mockResolvedValue(null);
  vi.mocked(db.$transaction).mockImplementation(((work: (tx: typeof noItem) => unknown) => work(noItem)) as never);
  vi.mocked(ports).mockReturnValue({ people: {}, reimbursees: { byId: async () => null } } as never);
});

describe("the reason limits the server holds", () => {
  it("rejects a receipt with a reason of 2,000 characters, and refuses one over", async () => {
    const rejected = vi.spyOn(receiptService, "rejectFinancial").mockResolvedValue({ id: "r-1" } as never);
    await reject(ctx(` ${"x".repeat(2000)} `));
    expect(rejected).toHaveBeenCalledWith("r-1", "x".repeat(2000));
    rejected.mockClear();
    await expect(reject(ctx("x".repeat(2001)))).rejects.toMatchObject({ status: 400, message: "A reason of up to 2000 characters is required to reject a receipt" });
    expect(rejected).not.toHaveBeenCalled();
  });

  // Nothing exists here to act on, so an accepted reason gets as far as a 404.
  it.each<[string, (reason: string) => Promise<unknown>]>([
    ["ignoring a file", (reason) => mailQueueService.ignoreReceiptFile("r-1", { reason })],
    ["discarding mail", (reason) => mailQueueService.discard(1, { reason })],
    ["resetting an allowance", (reason) => receiptService.resetOcrAllowance(7, { reason })],
  ])("accepts 500 characters for %s, and refuses one over", async (_what, run) => {
    await expect(run(` ${"x".repeat(500)} `)).rejects.toMatchObject({ status: 404 });
    await expect(run("x".repeat(501))).rejects.toMatchObject({ status: 400 });
  });
});

describe("reasonError", () => {
  it("names the limit only once the trimmed text is over it", () => {
    expect(reasonError(`  ${"x".repeat(5)}  `, 5)).toBeUndefined();
    expect(reasonError("x".repeat(6), 5)).toBe("Enter at most 5 characters");
  });
});
