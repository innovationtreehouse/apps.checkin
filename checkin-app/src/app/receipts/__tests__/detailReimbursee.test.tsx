import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import ReceiptDetailPage from "@checkin/receipt/pages/detail";

const UPLOADER = 1;
const REIMBURSED = 2;
const OTHER = 3;
let mockUserId = REIMBURSED;
let mockFinance = false;
let mockOcrEnabled = true;
let mockCopies: { id: string; state: string }[] = [];
let mockReceipt: Record<string, unknown> = {};

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "r1" }),
  usePathname: () => "/receipts/r1",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: mockUserId, ageBand: "adult" } } }) }));
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));
jest.mock("@checkin/receipt/components/ReceiptEditor", () => ({ __esModule: true, default: () => <div data-testid="editor" /> }));
jest.mock("@checkin/receipt/components/DuplicateCompare", () => ({
  __esModule: true,
  default: ({ paysViewer }: { paysViewer: boolean }) => <div data-testid="compare">{paysViewer ? "pays the viewer" : "pays someone else"}</div>,
}));
jest.mock("@checkin/receipt/components/api", () => ({
  ...jest.requireActual("@checkin/receipt/components/api"),
  useLoad: (path: string | null) => {
    const data = path === null ? null
      : path === "/r1" ? { ReceiptView: mockReceipt }
      : path === "/settings/ocr" ? { ocrEnabled: mockOcrEnabled }
      : path.endsWith("/duplicate-group") ? { members: mockCopies, dismissed: [] }
      : [];
    return { data, error: null, reload: jest.fn() };
  },
  useRoles: () => ({ isFinance: mockFinance, isBoard: false }),
  send: jest.fn(),
}));

const receipt = {
  id: "r1", uploadedAt: "2026-10-01T00:00:00Z", uploadedByUserId: UPLOADER, reimburseePersonId: REIMBURSED, retailer: "Acme", receiptDate: "2026-10-01",
  receiptTotalCents: 1000, taxCents: 0, shippingCents: 0, discountCents: 0, mimeType: "image/png", rotation: 0,
  needsReimbursement: true, isInKind: false, financialReviewReasons: [], lineItems: [],
};

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
});

beforeEach(() => {
  mockUserId = REIMBURSED;
  mockFinance = false;
  mockOcrEnabled = true;
  mockCopies = [];
});

const TURN = ["Rotate left", "Rotate right"];

/** Opens the receipt in `state` and answers the name of every button the page offers. */
const open = (state: string, over: Record<string, unknown> = {}) => {
  mockReceipt = { ...receipt, state, ...over };
  render(<MantineProvider><ReceiptDetailPage /></MantineProvider>);
  return screen.queryAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
};

const OPEN_STATES = ["ocr_queued", "auto_upload", "uploaded", "ocr_failed", "duplicate_flagged", "validation_failed", "submitter_review", "financial_review", "flow_error"];

describe("the person reimbursed opening a receipt someone else uploaded", () => {
  it.each([...OPEN_STATES, "discarded", "rejected", "receipt_finalized"])("only turns the image while it is %s", (state) => {
    expect(open(state, { rejectionUnacknowledged: state === "rejected" })).toEqual(TURN);
    expect(screen.queryByTestId("editor")).not.toBeInTheDocument();
  });

  it("sees the receiving step as well as where the expense stands", () => {
    open("receipt_finalized", { purchaseOutcome: { receiving: "received", money: { status: "awaiting_approval", notes: [] }, gift: null } });
    expect(screen.getByText("Received")).toBeInTheDocument();
    expect(screen.getByText("Waiting on approval")).toBeInTheDocument();
  });
});

describe("a finance holder who is the person reimbursed", () => {
  beforeEach(() => {
    mockFinance = true;
  });

  it.each(OPEN_STATES)("is offered no edit or decision while it is %s", (state) => {
    expect(open(state)).toEqual(TURN);
    expect(screen.queryByTestId("editor")).not.toBeInTheDocument();
  });

  it("is not offered to read a waiting receipt while automatic reading is off", () => {
    mockOcrEnabled = false;
    expect(open("ocr_queued")).toEqual(TURN);
  });

  it("is told someone else in finance decides", () => {
    open("financial_review");
    expect(screen.getByText("Someone else in finance decides on a receipt that pays you back.")).toBeInTheDocument();
  });

  it("compares possible copies as the person paid back", () => {
    mockCopies = [{ id: "r1", state: "duplicate_flagged" }, { id: "r2", state: "receipt_finalized" }];
    open("duplicate_flagged");
    expect(screen.getByTestId("compare")).toHaveTextContent("pays the viewer");
  });

  it("leaves the decision to finance holders the receipt does not pay", () => {
    mockUserId = OTHER;
    expect(open("financial_review")).toEqual([...TURN, "Approve", "Reject"]);
  });
});
