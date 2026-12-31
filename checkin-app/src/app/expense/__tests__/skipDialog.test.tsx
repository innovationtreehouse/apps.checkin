type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import ExpenseDetailPage from "@checkin/expense/pages/expenseDetail";
import { QUICKBOOKS_UNSURE } from "@checkin/quickbooks/accountTypes";
import { mockHeldSave, pastFadeOut, tryToDismiss } from "@/test-helpers/heldSave";
import { renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";

const DETAIL = "/api/expense/expenses/e1";
const expense = {
  id: "e1", vendorName: "Acme", receiptDate: "2026-10-01", receiptTotalCents: 1000, taxCents: 0, shippingCents: 0, discountCents: 0,
  currency: "USD", submittedAt: "2026-10-01T00:00:00Z", state: "qb_pending", needsReimbursement: false, reimburseePersonId: null,
  backfill: false, qbMatchState: "UNBOOKED", lineItems: [], approvals: [], flags: [],
};
const unbooked = { code: "QB_UNBOOKED", tab: "qb", actionable: true, amountCents: null, count: null, detail: null };

let detail: () => unknown;

beforeEach(() => {
  resetRtl();
  setSession({ id: 1, isFinance: true });
  (notifications.show as jest.Mock).mockClear();
  detail = () => ({ Expense: expense, ExpenseQueueReason: [unbooked], ExpenseExpectedQbEntry: null });
});
afterEach(() => jest.useRealTimers());

const openDialog = async () => {
  const none = () => [];
  const save = mockHeldSave({
    [DETAIL]: () => detail(), [`${DETAIL}/line-item-approvals`]: none, [`${DETAIL}/signoffs`]: none, [`${DETAIL}/qb-candidates`]: none,
    [`${DETAIL}/reimbursee-vendor`]: () => null, "/local-owners": none,
  });
  renderWithProviders(<ExpenseDetailPage id="e1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Skip" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByLabelText("Shouldn't be booked"));
  const type = (value: string) => fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value } });
  const skip = within(dialog).getByRole("button", { name: "Skip this expense" });
  return { ...save, dialog, type, skip };
};

const openAndSkip = async () => {
  const opened = await openDialog();
  opened.type("Refunded");
  fireEvent.click(opened.skip);
  return opened;
};

const detailReads = () => (global.fetch as jest.Mock).mock.calls.filter(([url, init]) => String(url) === DETAIL && !init?.method).length;

const expectOpenWithText = () => {
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByLabelText(/^Reason/)).toHaveValue("Refunded");
  expect(within(dialog).getByLabelText("Shouldn't be booked")).toBeChecked();
  expect(within(dialog).getByRole("button", { name: "Skip this expense" })).toBeEnabled();
};

describe("the Skip dialog", () => {
  it("sends a reason of 500 characters after trimming, and not one of 501", async () => {
    const { dialog, type, skip } = await openDialog();

    type(` ${"a".repeat(500)} `);
    expect(within(dialog).queryByText("Enter at most 500 characters")).not.toBeInTheDocument();
    expect(skip).toBeEnabled();

    type("a".repeat(501));
    expect(within(dialog).getByText("Enter at most 500 characters")).toBeInTheDocument();
    expect(skip).toBeDisabled();
  });

  it("sends a double press once and can't be dismissed while it saves, then closes on success", async () => {
    const { writes, answer, skip } = await openAndSkip();
    fireEvent.click(skip);
    await tryToDismiss();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(writes.map((w) => JSON.parse(w))).toEqual([{ action: "skip", basis: "not_to_book", reason: "Refunded" }]);

    await answer(200);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it.each([
    { how: "a refusal", status: 409 as const, message: "Try again." },
    { how: "a network failure", status: "offline" as const, message: "Couldn't reach the server. Check your connection and try again." },
  ])("rereads the expense and stays open with its text after $how", async ({ status, message }) => {
    const { answer } = await openAndSkip();
    const before = detailReads();
    await answer(status, { error: message });
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message })));
    await pastFadeOut();
    expect(detailReads()).toBe(before + 1);
    expectOpenWithText();
  });

  it("closes after a refusal when the reread expense no longer offers Skip", async () => {
    const { answer } = await openAndSkip();
    detail = () => ({ Expense: { ...expense, qbMatchState: "CREATED" }, ExpenseQueueReason: [], ExpenseExpectedQbEntry: null });
    await answer(409, { error: "Already booked." });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Already booked." }));
  });

  it("keeps its text when the reread never reaches the server either", async () => {
    const { answer } = await openAndSkip();
    detail = () => { throw new TypeError("fetch failed"); };
    jest.useFakeTimers();
    await answer("offline");
    // Past the last of the load's retries.
    await act(() => jest.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText("Couldn't load the expense")).toBeInTheDocument();
    expectOpenWithText();
  });

  it("stays open without a reread when the app can't tell whether it was booked", async () => {
    const { answer } = await openAndSkip();
    const before = detailReads();
    await answer(409, { error: "QuickBooks is not connected", code: QUICKBOOKS_UNSURE });
    expect(await screen.findByLabelText("I checked QuickBooks; skip anyway")).toBeInTheDocument();
    expect(detailReads()).toBe(before);
    expectOpenWithText();
  });
});
