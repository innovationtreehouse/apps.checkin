import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { MantineProvider } from "@mantine/core";
import ExpenseDetailPage from "@checkin/expense/pages/expenseDetail";
import { QUICKBOOKS_UNSURE } from "@checkin/quickbooks/accountTypes";

let mockLoads: Record<string, unknown> = {};
type OnCode = Record<string, (message: string) => void>;
const mockSend = jest.fn<Promise<boolean>, [string, string, unknown, string, OnCode?]>();
const mockApi = jest.fn<Promise<unknown>, [string]>();
const mockGoTo = jest.fn<void, [string]>();
const mockReload = jest.fn<void, [string]>();

jest.mock("@checkin/expense/components/api", () => ({
  useLoad: (path: string | null) => ({ data: path ? mockLoads[path] ?? null : null, error: null, reload: () => { if (path) mockReload(path); } }),
  useRoles: () => ({ isFinance: true, isBoard: false }),
  send: (...args: [string, string, unknown, string, OnCode?]) => mockSend(...args),
  api: (path: string) => mockApi(path),
  goTo: (href: string) => mockGoTo(href),
}));

beforeAll(() => {
  // Mantine's Select measures itself; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.matchMedia =
    window.matchMedia ||
    ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList);
});

const wrap = (ui: ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);

const reason = (code: string, over: Record<string, unknown> = {}) => ({ code, tab: "expenses", actionable: true, amountCents: null, count: null, detail: null, ...over });

const expense = (over: Record<string, unknown> = {}) => ({
  id: "e1", vendorName: "Acme", receiptDate: "2026-10-01", receiptTotalCents: 234_000, taxCents: 1240, shippingCents: 0, discountCents: 0,
  currency: "USD", submittedAt: "2026-10-01T00:00:00Z", state: "owner_approval", needsReimbursement: false, reimburseePersonId: null, backfill: false,
  qbMatchState: "UNMATCHED",
  lineItems: [{ id: 1, lineNumber: 1, description: "Bolts", partNumber: null, quantity: 1, unitPriceCents: 1000, totalPriceCents: 1000, isCapital: false, depreciationYears: null, capitalBudgetOwnerId: null }],
  approvals: [],
  flags: [],
  ...over,
});

function load(e: Record<string, unknown>, reasons: unknown[], extra: Record<string, unknown> = {}, expected: unknown = null) {
  mockLoads = {
    "/expenses/e1": { Expense: e, ExpenseQueueReason: reasons, ExpenseExpectedQbEntry: expected },
    "/expenses/e1/line-item-approvals": [],
    "/expenses/e1/signoffs": [],
    ...extra,
  };
}

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue(true);
  mockApi.mockReset();
  mockGoTo.mockReset();
  mockReload.mockReset();
});

describe("the reasons alert", () => {
  it("lists each reason in words with where it is answered, and marks the field", () => {
    load(expense(), [reason("TAX_NOT_REVIEWED", { amountCents: 1240 }), reason("BOARD_APPROVAL", { tab: "board", amountCents: 234_000 })]);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByText("Waiting on finance:")).toBeInTheDocument();
    expect(screen.getByText("Tax $12.40 not reviewed on the receipt · Approve tax, beside the tax")).toBeInTheDocument();
    expect(screen.getByText("Waiting on the Board:")).toBeInTheDocument();
    expect(screen.getByText("Board approval of a $2,340.00 purchase not recorded · Board authorization panel")).toBeInTheDocument();
    expect(screen.getByText("$12.40").closest("mark")).not.toBeNull();
    expect(screen.getByText("$2,340.00").closest("mark")).not.toBeNull();
  });

  it("shows nothing when the expense waits on no one", () => {
    load(expense(), []);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.queryByText("Waiting on finance:")).not.toBeInTheDocument();
    expect(screen.getByText("$12.40").closest("mark")).toBeNull();
  });
});

describe("Approve tax", () => {
  it("approves with the note optional", async () => {
    load(expense(), [reason("TAX_NOT_REVIEWED", { amountCents: 1240 })]);
    wrap(<ExpenseDetailPage id="e1" />);
    fireEvent.click(screen.getByRole("button", { name: "Approve tax" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/expenses/e1/tax-approval", "POST", { note: null }, "Tax approved"));
  });
});

describe("Skip in QuickBooks", () => {
  const unbooked = () => load(expense({ qbMatchState: "UNBOOKED" }), [reason("QB_UNBOOKED", { tab: "qb" })], { "/expenses/e1/qb-candidates": [] });

  it("takes a required basis and reason, then posts them", async () => {
    unbooked();
    wrap(<ExpenseDetailPage id="e1" />);
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    const confirm = await screen.findByRole("button", { name: "Skip this expense" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: "Bill 1234" } });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Booked by hand in QuickBooks"));
    expect(screen.queryByLabelText("I checked QuickBooks; skip anyway")).not.toBeInTheDocument();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith("/expenses/e1/qb-resolve", "POST", { action: "skip", basis: "booked_by_hand", reason: "Bill 1234" }, "Skipped in QuickBooks", expect.anything()),
    );
  });

  it("offers the confirmation only once the app can't tell, then sends it", async () => {
    unbooked();
    mockSend.mockImplementationOnce(async (_path, _method, _body, _success, onCode) => {
      onCode?.[QUICKBOOKS_UNSURE]?.("QuickBooks is not connected");
      return false;
    });
    wrap(<ExpenseDetailPage id="e1" />);
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    const confirm = await screen.findByRole("button", { name: "Skip this expense" });
    fireEvent.click(screen.getByLabelText("Shouldn't be booked"));
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: "Refunded" } });
    fireEvent.click(confirm);
    fireEvent.click(await screen.findByLabelText("I checked QuickBooks; skip anyway"));
    expect(screen.getByText("Not skipped: QuickBooks is not connected")).toBeInTheDocument();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mockSend).toHaveBeenLastCalledWith("/expenses/e1/qb-resolve", "POST", { action: "skip", basis: "not_to_book", reason: "Refunded", checkedQuickBooks: true }, "Skipped in QuickBooks", expect.anything()),
    );
  });

  it("is not offered to a viewer who cannot act on the reason", () => {
    load(expense({ qbMatchState: "UNBOOKED" }), [reason("QB_UNBOOKED", { tab: "qb", actionable: false })], { "/expenses/e1/qb-candidates": [] });
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.queryByRole("button", { name: "Skip" })).not.toBeInTheDocument();
  });

  it("says a skipped expense was not sent, and offers nothing more", () => {
    load(expense({ qbMatchState: "SKIPPED" }), []);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByText(/finance skipped it/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Skip" })).not.toBeInTheDocument();
  });
});

describe("an expense waiting for the Board", () => {
  const waiting = (over: Record<string, unknown>, mayRecord = true, missing: string[] = ["BOARD_APPROVAL"]) =>
    load(expense(over), [reason("BOARD_APPROVAL", { tab: "board", amountCents: 5000, actionable: mayRecord })], {
      "/expenses/e1/signoffs": [{ lineItemId: 1, filled: [], missing, blocked: [], actions: [], awaiting: [], mayRecordBoardAuthorization: mayRecord }],
    });
  const note = { noteInLieuOfReceipt: true, noteInLieuReason: "lost", needsReimbursement: true, reimburseePersonId: 1 };

  it("records the Board's decision on a note with its date and how it was made", async () => {
    waiting(note);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.queryByLabelText(/What the Board authorized/)).not.toBeInTheDocument();
    expect(screen.getByText(/A budget line doesn't count/)).toBeInTheDocument();
    expect(screen.getByText(/majority of the disinterested Directors/)).toBeInTheDocument();
    const record = screen.getByRole("button", { name: "Record the Board's decision" });
    fireEvent.change(screen.getByLabelText(/What the Board decided/), { target: { value: "Pay it" } });
    fireEvent.change(screen.getByLabelText(/Date of the decision/), { target: { value: "2026-12-01" } });
    expect(record).toBeDisabled();
    fireEvent.click(screen.getByLabelText("By email"));
    fireEvent.click(record);
    await waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith("/expenses/e1/board-authorization", "POST", { authorization: "Pay it (Board decision by email, 2026-12-01)" }, "Board decision recorded"),
    );
  });

  it("asks the same of a card-charge note only when a line takes the Board seat", () => {
    const card = { ...note, needsReimbursement: false, reimburseePersonId: null };
    waiting(card, true, ["BOARD", "BOARD_APPROVAL"]);
    const { unmount } = wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByLabelText(/What the Board decided/)).toBeInTheDocument();
    expect(screen.queryByText(/disinterested Directors/)).not.toBeInTheDocument();
    unmount();
    waiting(card);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByLabelText(/What the Board authorized/)).toBeInTheDocument();
  });

  it("keeps the ordinary form for a purchase with a receipt", () => {
    waiting({});
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByLabelText(/What the Board authorized/)).toBeInTheDocument();
    expect(screen.queryByText("No receipt: signed note")).not.toBeInTheDocument();
  });

  it("offers Skip to a finance holder who may not record the decision", () => {
    waiting(note, false);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.queryByRole("button", { name: "Record the Board's decision" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Skip" })).toBeInTheDocument();
  });

  it("skips it only as not to be booked", async () => {
    waiting(note);
    wrap(<ExpenseDetailPage id="e1" />);
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    fireEvent.change(await screen.findByLabelText(/^Reason/), { target: { value: "The Board refused" } });
    expect(screen.queryByLabelText("Booked by hand in QuickBooks")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Skip this expense" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    expect(mockSend.mock.calls[0].slice(0, 3)).toEqual(["/expenses/e1/qb-resolve", "POST", { action: "skip", basis: "not_to_book", reason: "The Board refused" }]);
  });
});

describe("the note's mark", () => {
  it("shows the mark, the reason and the earlier notes to a viewer who receives them", () => {
    load(expense({ noteInLieuOfReceipt: true, noteInLieuReason: "paid cash at a yard sale" }), []);
    mockLoads["/expenses/e1"] = { ...(mockLoads["/expenses/e1"] as object), ExpenseEarlierNotes: { count: 2 } };
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByText("No receipt: signed note")).toBeInTheDocument();
    expect(screen.getByText("Why there is no receipt: paid cash at a yard sale")).toBeInTheDocument();
    expect(screen.getByText("2 other signed notes from this person approved in the last 12 months.")).toBeInTheDocument();
  });

  it("shows a bucket approver the mark alone, as the response strips the rest", () => {
    load(expense({ noteInLieuOfReceipt: true }), []);
    mockLoads["/expenses/e1"] = { ...(mockLoads["/expenses/e1"] as object), ExpenseEarlierNotes: {} };
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByText("No receipt: signed note")).toBeInTheDocument();
    expect(screen.queryByText(/Why there is no receipt|signed notes/)).not.toBeInTheDocument();
  });
});

describe("the Reviews panel", () => {
  const drift = { id: 9, kind: "QB_DRIFT", audience: "FINANCE", detail: "amount", observed: JSON.stringify({ amount: 1500 }), checkedOffAt: null };

  it("keeps Accept the change disabled until the note says what finance did", async () => {
    load(expense({ qbMatchState: "CREATED", flags: [drift] }), [reason("QB_DRIFT", { tab: "qb", detail: "amount" })]);
    wrap(<ExpenseDetailPage id="e1" />);
    const accept = screen.getByRole("button", { name: "Accept the change" });
    expect(accept).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/What finance did/), { target: { value: "Treasurer corrected the amount in QuickBooks" } });
    expect(accept).toBeEnabled();
    fireEvent.click(accept);
    await waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith("/flags/9/check-off", "POST", { notes: "Treasurer corrected the amount in QuickBooks", shown: { detail: drift.detail, observed: drift.observed } }, "Review closed"),
    );
  });

  const expected = { key: "expense:e1", amountCents: 1000, accounts: ["60"], vendorId: null, txnDate: "2026-10-01" };

  it("shows the posted and current values side by side", () => {
    load(expense({ qbMatchState: "CREATED", flags: [drift] }), [], {}, expected);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByRole("columnheader", { name: "Posted" })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: "amount $10.00 $15.00" })).toBeInTheDocument();
  });

  it("shows the posted date beside a re-dated entry's date", () => {
    const redated = { ...drift, detail: "date", observed: JSON.stringify({ date: "2026-10-05" }) };
    load(expense({ qbMatchState: "CREATED", flags: [redated] }), [], {}, expected);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByRole("row", { name: "date 2026-10-01 2026-10-05" })).toBeInTheDocument();
  });

  it("names a duplicate to void and a closed expense never posted, and hides a retired kind", () => {
    load(expense({
      flags: [
        { id: 1, kind: "QB_DUPLICATE_TO_VOID", audience: "FINANCE", detail: "the entry posted for this expense needs voiding", checkedOffAt: null },
        { id: 2, kind: "QB_POST_HELD", audience: "FINANCE", detail: "closed but not posted: a line is missing a sign-off seat", checkedOffAt: null },
        { id: 3, kind: "QB_POST_FAILED", audience: "FINANCE", detail: "Account is inactive", checkedOffAt: null },
      ],
    }), []);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByRole("button", { name: "I voided it" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Mark handled" })).toBeDisabled();
    expect(screen.queryByText("Account is inactive")).not.toBeInTheDocument();
    expect(screen.queryByText(/Flags screen/)).not.toBeInTheDocument();
  });
});

describe("the QuickBooks panel for a post waiting on finance", () => {
  const candidates = [{ id: "77", txnDate: "2026-10-02", totalCents: 234_000, accountRef: "Card", vendorRef: null }];

  it("says why it was not sent, and picks a matching entry", async () => {
    load(expense({ qbMatchState: "AMBIGUOUS" }), [reason("QB_AWAITING_MATCH", { tab: "qb" })], { "/expenses/e1/qb-candidates": candidates });
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByText(/Not sent to QuickBooks: waiting for finance/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Pick" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/expenses/e1/qb-match", "POST", { qbTxnId: "77" }, "Matched to the QuickBooks entry"));
  });

  it("offers a failed post Retry, Match and Skip", async () => {
    load(expense({ qbMatchState: "NEEDS_FINANCE" }), [reason("QB_POST_FAILED", { tab: "qb" })], { "/expenses/e1/qb-candidates": candidates });
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByRole("button", { name: "Retry QuickBooks post" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Skip" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Pick" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/expenses/e1/qb-match", "POST", { qbTxnId: "77" }, "Matched to the QuickBooks entry"));
  });

  it("offers an expense that could not be prepared Retry, Match and Skip", async () => {
    load(expense({ state: "qb_error" }), [reason("QB_PROCESSING_FAILED", { tab: "qb" })], { "/expenses/e1/qb-candidates": candidates });
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByRole("button", { name: "Skip" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/expense-holds/e1/resubmit", "POST", {}, "Retried"));
    fireEvent.click(screen.getByRole("button", { name: "Pick" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/expenses/e1/qb-match", "POST", { qbTxnId: "77" }, "Matched to the QuickBooks entry"));
  });

  it("excludes an entry only with a reason", async () => {
    load(expense({ qbMatchState: "AMBIGUOUS" }), [reason("QB_AWAITING_MATCH", { tab: "qb" })], { "/expenses/e1/qb-candidates": candidates });
    wrap(<ExpenseDetailPage id="e1" />);
    fireEvent.click(screen.getByRole("button", { name: "Exclude" }));
    const confirm = screen.getByRole("button", { name: "Confirm exclusion" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Why this entry belongs to no expense/), { target: { value: "hand-booked rent" } });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mockSend).toHaveBeenCalledWith("/qb-exclusions", "POST", { qbTxnEntity: "Purchase", qbTxnId: "77", reason: "hand-booked rent" }, "Entry excluded from matching"),
    );
  });

  it("points a reimbursee without a vendor to the Reimbursee panel instead", () => {
    load(expense({ qbMatchState: "AMBIGUOUS", needsReimbursement: true, reimburseePersonId: 4 }), [reason("QB_VENDOR_MISSING", { tab: "qb" })]);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByText(/link one in the Reimbursee panel below/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pick" })).not.toBeInTheDocument();
  });
});

describe("back to the queue", () => {
  const retry = () => {
    load(expense({ qbMatchState: "NEEDS_FINANCE" }), [reason("QB_POST_FAILED", { tab: "qb", count: 5 })]);
  };
  /** The refreshed expense and its lines' acts, as the page refetches them after a decision. */
  const refetch = (detail: unknown, lines: unknown[] = []) =>
    mockApi.mockImplementation(async (path) => (path.endsWith("/signoffs") ? lines : detail));

  it("returns to the queue tab when the decision leaves the viewer nothing to act on", async () => {
    retry();
    refetch({ Expense: expense(), ExpenseQueueReason: [reason("SIGNER_HELD", { tab: "board", actionable: false })] });
    wrap(<ExpenseDetailPage id="e1" queueHref="/finance/review?queue=qb" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry QuickBooks post" }));
    await waitFor(() => expect(mockGoTo).toHaveBeenCalledWith("/finance/review?queue=qb"));
  });

  it("stays on the page while another reason is left for the viewer", async () => {
    retry();
    refetch({ Expense: expense(), ExpenseQueueReason: [reason("REIMBURSEE_TO_NAME")] });
    wrap(<ExpenseDetailPage id="e1" queueHref="/finance/review?queue=qb" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry QuickBooks post" }));
    await waitFor(() => expect(mockApi).toHaveBeenCalledWith("/expenses/e1"));
    expect(mockGoTo).not.toHaveBeenCalled();
  });

  it("returns to the Account holds tab after Resubmit clears the last hold", async () => {
    const line = { id: 1, lineNumber: 1, description: "Bolts", partNumber: null, quantity: 1, unitPriceCents: 1000, totalPriceCents: 1000, isCapital: false, depreciationYears: null, capitalBudgetOwnerId: null, manualQbAccount: "6110" };
    load(
      expense({ lineItems: [line], holds: [{ id: 3, lineItemId: 1, reason: "NO_PART_NUMBER", matchedRows: "[]", status: "PENDING" }] }),
      [reason("ACCOUNT_HOLD", { tab: "holds", count: 1 })],
    );
    refetch({ Expense: expense(), ExpenseQueueReason: [] });
    wrap(<ExpenseDetailPage id="e1" queueHref="/finance/review?queue=holds" />);
    fireEvent.click(screen.getByRole("button", { name: "Resubmit" }));
    await waitFor(() => expect(mockGoTo).toHaveBeenCalledWith("/finance/review?queue=holds"));
  });

  it("stays on the page while a line still has a main act for the viewer", async () => {
    retry();
    const line = { lineItemId: 1, filled: [], missing: ["TREASURER"], blocked: [], awaiting: [], mayRecordBoardAuthorization: false };
    refetch({ Expense: expense(), ExpenseQueueReason: [] }, [{ ...line, actions: [{ act: "sign", seat: "TREASURER", primary: true, noteRequired: false }] }]);
    wrap(<ExpenseDetailPage id="e1" queueHref="/finance/review?queue=qb" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry QuickBooks post" }));
    await waitFor(() => expect(mockApi).toHaveBeenCalledWith("/expenses/e1/signoffs"));
    expect(mockGoTo).not.toHaveBeenCalled();
  });

  it("always reloads in place when opened from anywhere else", async () => {
    retry();
    wrap(<ExpenseDetailPage id="e1" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry QuickBooks post" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    expect(mockApi).not.toHaveBeenCalled();
    expect(mockGoTo).not.toHaveBeenCalled();
  });
});

describe("required notes", () => {
  it("marks the exception note required", async () => {
    load(expense({ state: "owner_approval" }), [], {
      "/expenses/e1/line-item-approvals": [{ id: 5, lineItemId: 1, budgetOwnerId: 7, status: "pending" }],
      "/expenses/e1/signoffs": [{
        lineItemId: 1, filled: [], missing: [], blocked: [], awaiting: [],
        actions: [{ act: "raise-exception", primary: true, noteRequired: true }],
      }],
    });
    wrap(<ExpenseDetailPage id="e1" />);
    fireEvent.click(screen.getByRole("button", { name: "Raise exception" }));
    expect(await screen.findByLabelText(/Notes/)).toBeRequired();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
  });
});

describe("a refused QuickBooks action", () => {
  const line = { id: 1, lineNumber: 1, description: "Bolts", partNumber: null, quantity: 1, unitPriceCents: 1000, totalPriceCents: 1000, isCapital: false, depreciationYears: null, capitalBudgetOwnerId: null, manualQbAccount: "6110" };
  const cases: [string, () => void][] = [
    ["Retry QuickBooks post", () => load(expense({ qbMatchState: "NEEDS_FINANCE" }), [reason("QB_POST_FAILED", { tab: "qb", count: 5 })])],
    ["Retry", () => load(expense({ state: "qb_error" }), [reason("QB_PROCESSING_FAILED", { tab: "qb" })])],
    ["Book it", () => load(expense({ qbMatchState: "UNBOOKED" }), [reason("QB_UNBOOKED", { tab: "qb" })], { "/expenses/e1/qb-candidates": [] })],
    ["Resubmit", () => load(
      expense({ lineItems: [line], holds: [{ id: 3, lineItemId: 1, reason: "NO_PART_NUMBER", matchedRows: "[]", status: "PENDING" }] }),
      [reason("ACCOUNT_HOLD", { tab: "holds", count: 1 })],
    )],
  ];

  it.each(cases)("rereads the expense in place after a refused %s", async (button, setUp) => {
    setUp();
    mockSend.mockResolvedValue(false);
    wrap(<ExpenseDetailPage id="e1" queueHref="/finance/review?queue=qb" />);
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(mockReload).toHaveBeenCalledWith("/expenses/e1"));
    expect(mockGoTo).not.toHaveBeenCalled();
  });
});

describe("the line for an expense waiting on finance", () => {
  it("says it waits for finance, without claiming posts kept failing", () => {
    load(expense({ qbMatchState: "NEEDS_FINANCE" }), [reason("QB_POST_FAILED", { tab: "qb", detail: "the expense has no receipt date" })]);
    wrap(<ExpenseDetailPage id="e1" />);
    expect(screen.getByText("Not posted: the expense has no receipt date · QuickBooks panel")).toBeInTheDocument();
    expect(screen.getByText(/Not sent to QuickBooks: it waits for finance/)).toBeInTheDocument();
    expect(screen.queryByText(/kept failing/)).not.toBeInTheDocument();
  });
});
