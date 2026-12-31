import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db";
import { ReceiptStateConflictError, receiptRepo, recordFailure } from "../../repositories/receipt";
import { receiptService } from "../../services/receiptService";

const tx = { $queryRaw: vi.fn() };
vi.mock("../../db", () => ({ db: { $transaction: vi.fn(), receiptMailItem: { findFirst: vi.fn().mockResolvedValue(null) } } }));
vi.mock("../../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime")>()),
  requireActor: vi.fn().mockResolvedValue({ id: 7 }),
  getOrgId: vi.fn().mockResolvedValue("org-1"),
}));
vi.mock("../../repositories/receipt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../repositories/receipt")>()),
  receiptRepo: { find: vi.fn(), move: vi.fn(), listLineItems: vi.fn() },
  audit: vi.fn(),
  recordFailure: vi.fn(),
}));

const base = {
  id: "r-1",
  orgId: "org-1",
  uploadedByUserId: 7,
  pushedAt: null,
  retailer: "Hardware",
  receiptDate: "2026-11-01",
  receiptTotalCents: 500,
  shippingCents: 0,
  needsReimbursement: false,
  reimbursementFor: null,
  reimburseePersonId: null,
};
const inState = (state: string) => ({ ...base, state }) as never;
const outage = new Error("database went away");

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(db.$transaction).mockImplementation(((work: (t: typeof tx) => unknown) => work(tx)) as never);
  vi.mocked(receiptRepo.listLineItems).mockRejectedValue(outage);
});

describe("a step that has committed answers as done when the flow after it fails", () => {
  it("resubmit returns the receipt, now in flow_error, with the failure recorded", async () => {
    vi.mocked(receiptRepo.find)
      .mockResolvedValueOnce(inState("validation_failed"))
      .mockResolvedValueOnce(inState("uploaded"))
      .mockResolvedValueOnce(inState("flow_error"));

    await expect(receiptService.resubmit("r-1", "submitter")).resolves.toMatchObject({ id: "r-1", state: "flow_error" });

    expect(receiptRepo.move).toHaveBeenCalledWith(
      expect.objectContaining({ state: "validation_failed" }),
      "resubmit",
      expect.objectContaining({ audit: expect.objectContaining({ action: "resubmitted" }) }),
      { id: 7 },
      undefined,
    );
    expect(receiptRepo.move).toHaveBeenCalledWith(
      expect.objectContaining({ state: "uploaded" }),
      "failFlow",
      { audit: expect.objectContaining({ action: "pipeline_failed", valueAfter: outage.message }) },
      { id: 7 },
    );
    expect(recordFailure).toHaveBeenCalledWith(db, "r-1", outage);
  });

  it("submitter confirmation returns the receipt with the failure recorded", async () => {
    vi.mocked(receiptRepo.find)
      .mockResolvedValueOnce(inState("submitter_review"))
      .mockResolvedValueOnce(inState("submitter_review"))
      .mockResolvedValueOnce(inState("uploaded"))
      .mockResolvedValueOnce(inState("flow_error"));

    vi.mocked(receiptRepo.listLineItems).mockResolvedValueOnce([]);

    await expect(receiptService.submitterConfirm("r-1", { ...base, lineItems: [] })).resolves.toMatchObject({ id: "r-1", state: "flow_error" });

    expect(receiptRepo.move).toHaveBeenCalledWith(
      expect.objectContaining({ state: "submitter_review" }),
      "confirmBySubmitter",
      expect.objectContaining({ audit: expect.objectContaining({ action: "submitter_review_confirmed" }) }),
      { id: 7 },
      tx,
    );
    expect(recordFailure).toHaveBeenCalledWith(db, "r-1", outage);
  });
});

describe("a step that fails before it commits", () => {
  it("answers with its error and runs no flow", async () => {
    vi.mocked(receiptRepo.find).mockResolvedValueOnce(inState("validation_failed"));
    vi.mocked(receiptRepo.move).mockRejectedValueOnce(new ReceiptStateConflictError("validation_failed", "discarded"));

    await expect(receiptService.resubmit("r-1", "submitter")).rejects.toMatchObject({ status: 409 });

    expect(receiptRepo.find).toHaveBeenCalledTimes(1);
    expect(receiptRepo.listLineItems).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
  });
});
