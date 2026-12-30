import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import ReceiptDetailPage from "@checkin/receipt/pages/detail";

const mockReloadReceipt = jest.fn();
const mockReloadAudit = jest.fn();
const mockReceipt = {
  id: "r1", uploadedAt: "2026-10-01T00:00:00Z", uploadedByUserId: 7, retailer: "Acme", receiptDate: "2026-10-01",
  receiptTotalCents: 1000, taxCents: 0, shippingCents: 0, discountCents: 0, mimeType: "application/pdf", state: "receipt_finalized", pushedAt: null,
  needsReimbursement: false, isInKind: false, financialReviewReasons: [], lineItems: [],
};

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "r1" }),
  usePathname: () => "/receipts/r1",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: 2, ageBand: "adult" } } }) }));
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
jest.mock("@checkin/receipt/components/ReceiptFile", () => ({ __esModule: true, default: () => <figure /> }));
jest.mock("@checkin/receipt/components/api", () => ({
  ...jest.requireActual("@checkin/receipt/components/api"),
  useLoad: (path: string | null) => ({
    data: path === "/r1" ? { ReceiptView: mockReceipt } : path === null ? null : [],
    error: null,
    reload: path === "/r1" ? mockReloadReceipt : path === "/r1/audit-logs" ? mockReloadAudit : jest.fn(),
  }),
  useRoles: () => ({ isFinance: true, isBoard: false }),
}));

const show = jest.mocked(notifications.show);
const realFetch = global.fetch;

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
});
beforeEach(() => jest.clearAllMocks());
afterEach(() => {
  global.fetch = realFetch;
});

const pressSend = (pushed: boolean) => {
  const fetchMock = jest.fn(async () => new Response(JSON.stringify({ pushed }), { status: 200 }));
  global.fetch = fetchMock;
  render(<MantineProvider><ReceiptDetailPage /></MantineProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Send downstream" }));
  return fetchMock;
};

const reloaded = () =>
  waitFor(() => {
    expect(mockReloadReceipt).toHaveBeenCalledTimes(1);
    expect(mockReloadAudit).toHaveBeenCalledTimes(1);
  });

describe("Send downstream on a finalized receipt", () => {
  it("says Sent and reloads when the receipt was delivered", async () => {
    const fetchMock = pressSend(true);
    await reloaded();
    expect(fetchMock).toHaveBeenCalledWith("/api/receipts/r1/push-to-inventory", expect.objectContaining({ method: "POST" }));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ message: "Sent", color: "green" }));
  });

  it("raises a red chip that stays, never says Sent, and reloads when the receipt was not delivered", async () => {
    pressSend(false);
    await reloaded();
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Couldn't send this receipt downstream",
      message: "This receipt is still waiting to be sent, and stays that way until someone sends it again.",
      color: "red",
      autoClose: false,
    }));
  });
});
