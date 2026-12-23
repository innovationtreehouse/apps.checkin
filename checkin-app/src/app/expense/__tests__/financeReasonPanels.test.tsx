/** Each reason finance or the Board must act shows on its expense beside the panel that answers it. */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import ExpenseDetailPage from "@checkin/expense/pages/expenseDetail";

let mockLoads: Record<string, unknown> = {};
const mockSend = jest.fn<Promise<boolean>, unknown[]>();

jest.mock("@checkin/expense/components/api", () => ({
  useLoad: (path: string | null) => ({ data: path ? mockLoads[path] ?? null : null, error: null, reload: () => {} }),
  useRoles: () => ({ isFinance: true, isBoard: false }),
  send: (...args: unknown[]) => mockSend(...args),
  api: async () => null,
  goTo: () => {},
}));

beforeAll(() => {
  // Mantine's Select measures itself; jsdom has no ResizeObserver.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue(true);
});

const capitalLine = { id: 1, lineNumber: 1, description: "Lathe", partNumber: null, quantity: 1, unitPriceCents: 234_000, totalPriceCents: 234_000, isCapital: true, depreciationYears: 5, capitalBudgetOwnerId: 7 };

function open(code: string, over: { tab?: string; expense?: Record<string, unknown>; signoffs?: unknown[] } = {}) {
  mockLoads = {
    "/expenses/e1": {
      Expense: {
        id: "e1", vendorName: "Acme", receiptDate: "2026-10-01", receiptTotalCents: 234_000, taxCents: 0, shippingCents: 0, discountCents: 0,
        currency: "USD", submittedAt: "2026-10-01T00:00:00Z", state: "owner_approval", needsReimbursement: false, reimburseePersonId: null, backfill: false,
        qbMatchState: "UNMATCHED", lineItems: [capitalLine], approvals: [], flags: [], ...over.expense,
      },
      ExpenseQueueReason: [{ code, tab: over.tab ?? "expenses", actionable: true, amountCents: 234_000, count: null, detail: null }],
      ExpenseExpectedQbEntry: null,
    },
    "/expenses/e1/line-item-approvals": [],
    "/expenses/e1/signoffs": over.signoffs ?? [],
  };
  render(<MantineProvider><ExpenseDetailPage id="e1" /></MantineProvider>);
}

/** The panel under `title`, so a button elsewhere on the page cannot stand in for the one that answers the reason. */
const panel = (title: string) => within(screen.getByText(title).parentElement as HTMLElement);

describe("the panel that answers each reason", () => {
  it("capital review: submits which lines are capital", async () => {
    open("CAPITAL_REVIEW", { expense: { state: "capital_review" } });
    expect(screen.getByText("Capital review · Capital review panel")).toBeInTheDocument();
    fireEvent.click(panel("Capital review").getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(
      "/expenses/e1/capital-review/submit", "POST", { lineItems: [{ lineItemId: 1, isCapital: true, depreciationYears: 5 }] }, "Capital review submitted",
    ));
  });

  it("depreciation cycle: submits each capital line's years and bucket", async () => {
    open("DEPRECIATION_CYCLE", { expense: { state: "set_depreciation_cycle" } });
    expect(screen.getByText("Depreciation cycle · Depreciation cycle panel")).toBeInTheDocument();
    fireEvent.click(panel("Depreciation cycle").getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(
      "/expenses/e1/set-depreciation-cycle/submit", "POST", { items: [{ lineItemId: 1, depreciationYears: 5, budgetOwnerId: 7 }] }, "Depreciation cycle set",
    ));
  });

  it("board approval: records what the Board authorized", async () => {
    open("BOARD_APPROVAL", { tab: "board", signoffs: [{ lineItemId: 1, filled: [], missing: [], blocked: [], awaiting: [], actions: [], mayRecordBoardAuthorization: true }] });
    expect(screen.getByText("Board approval of a $2,340.00 purchase not recorded · Board authorization panel")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/What the Board authorized/), { target: { value: "Approved in the October minutes" } });
    fireEvent.click(panel("Board authorization").getByRole("button", { name: "Record Board authorization" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(
      "/expenses/e1/board-authorization", "POST", { authorization: "Approved in the October minutes" }, "Board authorization recorded",
    ));
  });

  it("reimbursee to name: marks the gap and names who is paid back", async () => {
    open("REIMBURSEE_TO_NAME", { expense: { needsReimbursement: true } });
    expect(screen.getByText("Reimbursee to name · Reimbursee panel")).toBeInTheDocument();
    expect(screen.getByText("(unknown — held)").closest("mark")).not.toBeNull();
    fireEvent.click(screen.getByLabelText(/Not a Treehouse Member/));
    fireEvent.change(screen.getByLabelText(/Their full name/), { target: { value: "Jane Doe" } });
    fireEvent.click(screen.getByLabelText(/They are an adult/));
    fireEvent.click(screen.getByRole("button", { name: "Set reimbursee" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith(
      "/expenses/e1/reimbursee", "PUT", { newPerson: { name: "Jane Doe", isAdult: true } }, "Reimbursee set", expect.anything(),
    ));
  });
});
