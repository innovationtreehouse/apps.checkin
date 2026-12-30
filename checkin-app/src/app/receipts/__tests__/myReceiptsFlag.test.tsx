import { render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import MyReceiptsPage from "@checkin/receipt/pages/mine";

const row = (id: string, retailer: string, state: string) => ({
  id, uploadedAt: "2026-10-01T00:00:00Z", uploadedByUserId: 1, retailer, receiptDate: "2026-10-01",
  receiptTotalCents: 1000, state, needsReimbursement: false, isInKind: false,
});
const rows = [
  row("a", "Acme", "validation_failed"),
  row("b", "Bolt Co", "financial_review"),
  row("c", "Cogs", "submitter_review"),
  row("d", "Drills", "receipt_finalized"),
  { ...row("e", "Epoxy", "submitter_review"), needsReimbursement: true, reimburseePersonId: 2 },
  { ...row("f", "Files", "rejected"), validationNotes: "Personal purchase", rejectionUnacknowledged: true },
  { ...row("i", "Irons", "rejected"), validationNotes: "Seen already", rejectionUnacknowledged: false },
  { ...row("g", "Glue", "receipt_finalized"), purchaseOutcome: { receiving: "received", money: { status: "complete", notes: [] }, gift: null } },
  { ...row("h", "Hinges", "receipt_finalized"), purchaseOutcome: { receiving: "received", money: { status: "line_rejected", notes: ["Not a program cost"] }, gift: null } },
];
const reimbursed = (id: string, retailer: string, state: string) => ({
  id, state, retailer, receiptDate: "2026-10-02", receiptTotalCents: 2500, rejectionReason: null, reimbursement: { paidOn: null }, purchaseOutcome: null,
});
const paysMeBack = [reimbursed("p", "Paint Co", "financial_review"), reimbursed("q", "Quartz", "submitter_review")];

jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: 2, ageBand: "adult" } } }) }));

jest.mock("@checkin/receipt/components/api", () => ({
  ...jest.requireActual("@checkin/receipt/components/api"),
  useLoad: (path: string) => ({ data: path === "/reimbursements" ? paysMeBack : rows, error: null, reload: jest.fn() }),
}));

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const rowOf = (retailer: string) => screen.getByText(retailer).closest("tr") as HTMLElement;

describe("My receipts", () => {
  it("flags the rows that wait on their uploader", () => {
    render(<MantineProvider><MyReceiptsPage /></MantineProvider>);
    expect(within(rowOf("Acme")).getByText("Needs you")).toBeInTheDocument();
    expect(within(rowOf("Cogs")).getByText("Needs you")).toBeInTheDocument();
    expect(within(rowOf("Bolt Co")).queryByText("Needs you")).not.toBeInTheDocument();
    expect(within(rowOf("Drills")).queryByText("Needs you")).not.toBeInTheDocument();
  });

  it("tells the uploader their own receipt needs their review", () => {
    render(<MantineProvider><MyReceiptsPage /></MantineProvider>);
    expect(within(rowOf("Cogs")).getByText("Needs your review")).toBeInTheDocument();
  });

  it("does not flag a reimbursement for someone else, which the person reimbursed confirms", () => {
    render(<MantineProvider><MyReceiptsPage /></MantineProvider>);
    expect(within(rowOf("Epoxy")).queryByText("Needs you")).not.toBeInTheDocument();
  });

  it("shows finance's reason on a rejected receipt", () => {
    render(<MantineProvider><MyReceiptsPage /></MantineProvider>);
    expect(within(rowOf("Files")).getByText("Reason: Personal purchase")).toBeInTheDocument();
  });

  it("flags a rejected receipt until its uploader acknowledges it", () => {
    render(<MantineProvider><MyReceiptsPage /></MantineProvider>);
    expect(within(rowOf("Files")).getByText("Needs you")).toBeInTheDocument();
    expect(within(rowOf("Irons")).queryByText("Needs you")).not.toBeInTheDocument();
    expect(within(rowOf("Irons")).getByText("Reason: Seen already")).toBeInTheDocument();
  });

  it("shows where a finalized receipt's purchase stands, with an approver's note on a rejected line", () => {
    render(<MantineProvider><MyReceiptsPage /></MantineProvider>);
    expect(within(rowOf("Glue")).getByText("Complete")).toBeInTheDocument();
    expect(within(rowOf("Hinges")).getByText("Line rejected: Not a program cost")).toBeInTheDocument();
    expect(within(rowOf("Drills")).queryByText(/Received|Complete/)).not.toBeInTheDocument();
  });

  it("lists, each opening its page, receipts someone else uploaded that pay the caller back, wherever they stand", () => {
    render(<MantineProvider><MyReceiptsPage /></MantineProvider>);
    expect(screen.getByText("Receipts others uploaded that pay you back")).toBeInTheDocument();
    expect(within(rowOf("Paint Co")).getByText("Finance review")).toBeInTheDocument();
    expect(within(rowOf("Quartz")).getByText("Needs submitter review")).toBeInTheDocument();
    for (const [retailer, id] of [["Paint Co", "p"], ["Quartz", "q"]]) {
      expect(within(rowOf(retailer)).queryByText("Needs you")).not.toBeInTheDocument();
      expect(within(rowOf(retailer)).queryByRole("button")).not.toBeInTheDocument();
      expect(within(rowOf(retailer)).getByRole("link", { name: "2026-10-02" })).toHaveAttribute("href", `/receipts/${id}`);
    }
  });
});
