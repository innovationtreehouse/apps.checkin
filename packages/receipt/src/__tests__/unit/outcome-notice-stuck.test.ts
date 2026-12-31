import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutcomeMail } from "../../contract";
import { db } from "../../db";
import { outcomeMail } from "../../runtime";
import { HAND_OVER_FAILED_AGAIN, retryOutcomeNotice, sweepOutcomeNotices } from "../../services/outcomeNotices";
import { retryStuckItem } from "../../stuckItems";

/** The receipt fields a notice reads. */
type NoticeReceipt = { uploadedByUserId: number; reimburseePersonId: number | null; details: { retailer: string | null; receiptDate: string | null } | null };
const { findReceipt } = vi.hoisted(() => ({ findReceipt: vi.fn<() => Promise<NoticeReceipt>>() }));

vi.mock("../../db", () => ({
  db: {
    receiptOutcomeNotice: { findMany: vi.fn(), findFirst: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    receipt: { findUniqueOrThrow: findReceipt, findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("../../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime")>()),
  getOrgId: vi.fn().mockResolvedValue("org-1"),
  outcomeMail: vi.fn(),
}));
vi.mock("../../lib/livePeople", () => ({ withLivePeople: vi.fn(async <T>(rows: T[]) => rows) }));

const notice = db.receiptOutcomeNotice;
const post = vi.fn<OutcomeMail["post"]>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(outcomeMail).mockReturnValue({ post });
  vi.mocked(notice.findUniqueOrThrow).mockResolvedValue({ id: 5, receiptId: "r-1", event: "receipt_rejected" } as Awaited<ReturnType<typeof notice.findUniqueOrThrow>>);
  findReceipt.mockResolvedValue({ uploadedByUserId: 7, reimburseePersonId: null, details: { retailer: "Acme", receiptDate: "2026-10-02" } });
});

describe("a receipt outcome notice whose hand-over fails", () => {
  it("is stamped stuck with its first failure time and reason, and the sweep counts it as failed", async () => {
    vi.mocked(notice.findMany).mockResolvedValue([{ id: 5 }] as Awaited<ReturnType<typeof notice.findMany>>);
    post.mockRejectedValue(new Error("outbox down"));

    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 1 });
    expect(notice.updateMany).toHaveBeenCalledWith({ where: { id: 5, firstFailedAt: null }, data: { firstFailedAt: expect.any(Date) } });
    expect(notice.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { failureReason: "Not handed to the email outbox: outbox down" } });
  });

  it("the sweep reads only notices never tried", async () => {
    vi.mocked(notice.findMany).mockResolvedValue([]);

    await sweepOutcomeNotices();
    expect(notice.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { orgId: "org-1", doneAt: null, claimedAt: null, firstFailedAt: null } }));
  });

  it("Retry from the Problems list hands a stuck notice over and marks it done", async () => {
    vi.mocked(notice.findFirst).mockResolvedValue({ id: 5 } as Awaited<ReturnType<typeof notice.findFirst>>);
    post.mockResolvedValue(undefined);

    await retryStuckItem({ id: "5", step: "outcome email" });
    expect(notice.findFirst).toHaveBeenCalledWith({ where: { id: 5, orgId: "org-1", doneAt: null, claimedAt: null, firstFailedAt: { not: null } }, select: { id: true } });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ receiptId: "r-1" }), "uploader", "receipt-outcome-r-1-receipt_rejected-uploader");
    expect(notice.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { doneAt: expect.any(Date) } });
  });

  it("Retry hands over no copy a send outside the outbox already stamped sent", async () => {
    vi.mocked(notice.findFirst).mockResolvedValue({ id: 5 } as Awaited<ReturnType<typeof notice.findFirst>>);
    vi.mocked(notice.findUniqueOrThrow).mockResolvedValue({ id: 5, receiptId: "r-1", event: "receipt_rejected", uploaderSentAt: new Date() } as Awaited<ReturnType<typeof notice.findUniqueOrThrow>>);
    findReceipt.mockResolvedValue({ uploadedByUserId: 7, reimburseePersonId: 8, details: null });
    post.mockResolvedValue(undefined);

    await retryOutcomeNotice(5);
    expect(post.mock.calls.map(([, to]) => to)).toEqual(["reimbursee"]);
  });

  it("a Retry that fails again answers 409 and leaves it stuck", async () => {
    vi.mocked(notice.findFirst).mockResolvedValue({ id: 5 } as Awaited<ReturnType<typeof notice.findFirst>>);
    post.mockRejectedValue(new Error("outbox down"));

    await expect(retryOutcomeNotice(5)).rejects.toMatchObject({ status: 409, message: HAND_OVER_FAILED_AGAIN });
    expect(notice.update).not.toHaveBeenCalledWith({ where: { id: 5 }, data: { doneAt: expect.any(Date) } });
  });

  it("a Retry answers 404 for a notice not stuck and 503 while mail out is unbound", async () => {
    vi.mocked(notice.findFirst).mockResolvedValue(null);
    await expect(retryOutcomeNotice(5)).rejects.toMatchObject({ status: 404 });
    await expect(retryOutcomeNotice(Number("x"))).rejects.toMatchObject({ status: 404 });

    vi.mocked(notice.findFirst).mockResolvedValue({ id: 5 } as Awaited<ReturnType<typeof notice.findFirst>>);
    vi.mocked(outcomeMail).mockReturnValue(null);
    await expect(retryOutcomeNotice(5)).rejects.toMatchObject({ status: 503 });
    expect(post).not.toHaveBeenCalled();
  });
});
