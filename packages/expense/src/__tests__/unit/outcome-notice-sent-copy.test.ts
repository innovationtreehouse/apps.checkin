/** An outcome notice a send outside the outbox half sent hands over only the copy still owed — no database. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutcomeMail } from "../../contract";
import { db } from "../../db";
import { getExpenseRuntime } from "../../runtime";
import { retryOutcomeNotice, sendOutcomeNotices, sweepOutcomeNotices } from "../../lib/outcome-notices";

vi.mock("../../db", () => ({
  db: {
    expenseOutcomeNotice: { findMany: vi.fn(), findFirst: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    expense: { findUniqueOrThrow: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock("../../runtime", () => ({ getOrgId: vi.fn().mockResolvedValue("org-1"), getExpenseRuntime: vi.fn() }));
vi.mock("../../lib/livePeople", () => ({ withLiveParties: vi.fn(async <T>(rows: T[]) => rows) }));

type NoticeRow = Awaited<ReturnType<typeof db.expenseOutcomeNotice.findUniqueOrThrow>>;
type ExpenseRow = Awaited<ReturnType<typeof db.expense.findUniqueOrThrow>>;

const notice = db.expenseOutcomeNotice;
const post = vi.fn<OutcomeMail["post"]>();
const row = (stamps: { uploaderSentAt?: Date; reimburseeSentAt?: Date }) =>
  ({ id: 5, expenseId: "e-1", event: "expense_line_rejected", ...stamps }) as NoticeRow;
const recipients = () => post.mock.calls.map(([, to]) => to);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getExpenseRuntime).mockReturnValue({ outcomeMail: { post } } as unknown as ReturnType<typeof getExpenseRuntime>);
  vi.mocked(db.expense.findUniqueOrThrow).mockResolvedValue({ submitterId: 7, reimburseePersonId: 8, vendorName: "Acme", receiptDate: null } as ExpenseRow);
  vi.mocked(notice.findFirst).mockResolvedValue({ id: 5 } as NoticeRow);
  vi.mocked(notice.findMany).mockResolvedValue([{ id: 5 }] as NoticeRow[]);
  post.mockResolvedValue(undefined);
});

describe("an outcome notice with one copy stamped sent", () => {
  it("Retry hands over only the reimbursee's copy when the uploader's is stamped", async () => {
    vi.mocked(notice.findUniqueOrThrow).mockResolvedValue(row({ uploaderSentAt: new Date() }));

    await retryOutcomeNotice(5);
    expect(recipients()).toEqual(["reimbursee"]);
    expect(notice.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { doneAt: expect.any(Date) } });
  });

  it("Retry hands over only the uploader's copy when the reimbursee's is stamped", async () => {
    vi.mocked(notice.findUniqueOrThrow).mockResolvedValue(row({ reimburseeSentAt: new Date() }));

    await retryOutcomeNotice(5);
    expect(recipients()).toEqual(["uploader"]);
  });

  it("Retry hands over nothing and marks the notice done when both copies are stamped", async () => {
    vi.mocked(notice.findUniqueOrThrow).mockResolvedValue(row({ uploaderSentAt: new Date(), reimburseeSentAt: new Date() }));

    await retryOutcomeNotice(5);
    expect(post).not.toHaveBeenCalled();
    expect(notice.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { doneAt: expect.any(Date) } });
  });

  it("the daily run skips the stamped copy", async () => {
    vi.mocked(notice.findUniqueOrThrow).mockResolvedValue(row({ uploaderSentAt: new Date() }));

    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 1, failed: 0 });
    expect(recipients()).toEqual(["reimbursee"]);
  });

  it("the hand-over after a transition skips the stamped copy", async () => {
    vi.mocked(notice.findUniqueOrThrow).mockResolvedValue(row({ reimburseeSentAt: new Date() }));

    await sendOutcomeNotices(["e-1"]);
    expect(recipients()).toEqual(["uploader"]);
  });

  it("an unstamped notice still hands over both copies", async () => {
    vi.mocked(notice.findUniqueOrThrow).mockResolvedValue(row({}));

    await retryOutcomeNotice(5);
    expect(recipients()).toEqual(["uploader", "reimbursee"]);
  });
});
