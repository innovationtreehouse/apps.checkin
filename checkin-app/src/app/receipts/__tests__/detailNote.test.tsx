import { act, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import ReceiptDetailPage from "@checkin/receipt/pages/detail";

const UPLOADER = 1;
const REIMBURSED = 2;
const OTHER = 3;
let mockUserId = UPLOADER;
let mockFinance = false;
let mockReceipt: Record<string, unknown> = {};
const mockReload = jest.fn();
const mockSend = jest.fn<Promise<boolean>, unknown[]>();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "n1" }),
  usePathname: () => "/receipts/n1",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: mockUserId, ageBand: "adult" } } }) }));
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));
jest.mock("@checkin/receipt/components/ReceiptFile", () => ({ __esModule: true, default: () => <div data-testid="file" /> }));
jest.mock("@checkin/receipt/components/api", () => ({
  ...jest.requireActual("@checkin/receipt/components/api"),
  useLoad: (path: string | null) => {
    const data = path === null ? null
      : path === "/n1" ? { ReceiptView: mockReceipt }
      : path === "/api/profile" ? { profile: { name: "Pat Doe" } }
      : path === "/settings/ocr" ? { ocrEnabled: true }
      : [];
    return { data, error: null, reload: () => mockReload(path) };
  },
  useRoles: () => ({ isFinance: mockFinance, isBoard: false }),
  send: (...args: unknown[]) => mockSend(...args),
}));

const note = {
  id: "n1", uploadedAt: "2026-10-01T00:00:00Z", uploadedByUserId: UPLOADER, reimburseePersonId: null, retailer: "Yard sale", receiptDate: "2026-10-01",
  receiptTotalCents: 5000, taxCents: 0, shippingCents: 0, tipCents: 0, feeCents: 0, discountCents: 0, currency: "USD", mimeType: "", rotation: 0, state: "submitter_review",
  needsReimbursement: false, isInKind: false, financialReviewReasons: [], noteReason: "Lost", notePaymentType: "org_card", reviewedAt: null,
  lineItems: [{ id: 1, lineNumber: 1, description: "Clamps", partNumber: null, manufacturer: null, quantity: 1, unitPriceCents: 5000, totalPriceCents: 5000, isDelayed: false }],
};

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUserId = UPLOADER;
  mockFinance = false;
  mockSend.mockResolvedValue(true);
});

const open = (over: Record<string, unknown> = {}) => {
  mockReceipt = { ...note, ...over };
  render(<MantineProvider><ReceiptDetailPage /></MantineProvider>);
};
const signButton = () => screen.queryByRole("button", { name: "Sign this note" });

describe("the signing page", () => {
  it("shows the purchaser the note in place of a file, and sends exactly that text", async () => {
    open();
    expect(screen.queryByTestId("file")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    const shown = screen.getByText(/^Purchaser: Pat Doe/).textContent;
    await act(async () => {
      fireEvent.click(signButton()!);
    });
    expect(mockSend).toHaveBeenCalledWith("/n1/submitter-confirm", "POST", { signedText: shown }, "Note signed", "Couldn't sign this note", { runsFlow: true });
  });

  it("reads the note and the name again after a refusal", async () => {
    mockSend.mockResolvedValue(false);
    open();
    await act(async () => {
      fireEvent.click(signButton()!);
    });
    expect(mockReload).toHaveBeenCalledWith("/n1");
    expect(mockReload).toHaveBeenCalledWith("/api/profile");
  });

  it("can't be signed with unsaved changes", () => {
    open();
    fireEvent.change(screen.getByLabelText("Why there is no receipt"), { target: { value: "Yard sale" } });
    expect(screen.getByText("Save or undo your changes before you sign.")).toBeInTheDocument();
    expect(signButton()).toBeDisabled();
  });

  it("asks how the purchaser paid before a card charge becomes a reimbursement", async () => {
    open();
    const paid = screen.getByRole("button", { name: "I paid for this myself" });
    expect(paid).toBeDisabled();
    fireEvent.click(screen.getByRole("textbox", { name: "How you paid" }));
    fireEvent.click(screen.getByRole("option", { name: "Cash" }));
    await act(async () => {
      fireEvent.click(paid);
    });
    expect(mockSend.mock.calls[0].slice(0, 3)).toEqual(["/n1/reimbursement", "PUT", { needsReimbursement: true, notePaymentType: "cash" }]);
  });
});

describe("a note its viewer doesn't sign here", () => {
  it("leaves the signature to the person reimbursed", () => {
    open({ needsReimbursement: true, reimburseePersonId: REIMBURSED, notePaymentType: "cash" });
    expect(signButton()).not.toBeInTheDocument();
    expect(screen.getByText("The person reimbursed signs this note.")).toBeInTheDocument();
    expect(screen.getByText("Not signed yet")).toBeInTheDocument();
  });

  it("shows finance the signed note with its purchaser, and no file", () => {
    mockUserId = OTHER;
    mockFinance = true;
    open({ state: "receipt_finalized", needsReimbursement: true, reimburseePersonId: REIMBURSED, reimbursementFor: "Rae Roe", notePaymentType: "cash", reviewedAt: "2026-10-02T00:00:00Z" });
    expect(screen.getByText(/^Purchaser: Rae Roe/)).toBeInTheDocument();
    expect(screen.getByText("Signed")).toBeInTheDocument();
    expect(screen.queryByTestId("file")).not.toBeInTheDocument();
    expect(signButton()).not.toBeInTheDocument();
  });
});
