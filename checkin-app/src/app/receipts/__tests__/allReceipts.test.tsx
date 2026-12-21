import { fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import AllReceiptsPage from "@checkin/receipt/pages/all";

const mockReplace = jest.fn();
const mockPush = jest.fn();
let mockSearch = new URLSearchParams();
let mockUser: Record<string, unknown> = {};

jest.mock("next/navigation", () => ({
  usePathname: () => "/receipts/all",
  useSearchParams: () => mockSearch,
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: 2, ageBand: "adult", ...mockUser } } }) }));

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const row = { id: "r1", uploadedAt: "2026-10-01T00:00:00Z", uploadedByUserId: 7, retailer: "Made-up Hardware", receiptDate: "2026-10-01", receiptTotalCents: 8412, state: "receipt_finalized", needsReimbursement: false, isInKind: false };

let fetchMock: jest.Mock<Promise<Response>, [string]>;
beforeEach(() => {
  mockSearch = new URLSearchParams();
  mockReplace.mockClear();
  fetchMock = jest.fn<Promise<Response>, [string]>(async () => new Response(JSON.stringify([row]), { status: 200 }));
  global.fetch = fetchMock as unknown as typeof fetch;
});

function renderAs(roles: Record<string, boolean>) {
  mockUser = roles;
  render(
    <MantineProvider>
      <AllReceiptsPage />
    </MantineProvider>,
  );
}

describe("All receipts", () => {
  it.each<Record<string, boolean>>([{ isFinance: true }, { isBoardMember: true }])("lists the first page for %o, each row opening the receipt", async (roles) => {
    renderAs(roles);
    const link = await screen.findByRole("link", { name: new Date(row.uploadedAt).toLocaleDateString() });
    expect(link.getAttribute("href")).toBe("/receipts/r1?queue=all");
    expect(screen.getByText("Made-up Hardware")).toBeTruthy();
    expect(fetchMock.mock.calls[0][0]).toBe("/api/receipts?page=1&limit=50");
  });

  it("tells finance a receipt back with its submitter needs submitter review, and the submitter it needs theirs", async () => {
    const waiting = { ...row, state: "submitter_review" };
    fetchMock.mockImplementation(async () => new Response(JSON.stringify([
      { ...waiting, id: "theirs", retailer: "Their Hardware" },
      { ...waiting, id: "mine", retailer: "My Hardware", uploadedByUserId: 2 },
    ]), { status: 200 }));
    renderAs({ isFinance: true });
    const theirs = (await screen.findByText("Their Hardware")).closest("tr") as HTMLElement;
    const mine = screen.getByText("My Hardware").closest("tr") as HTMLElement;
    expect(within(theirs).getByText("Needs submitter review")).toBeTruthy();
    expect(within(mine).getByText("Needs your review")).toBeTruthy();
  });

  it("loads nothing for anyone else", () => {
    renderAs({ isOperations: true });
    expect(screen.getByText("All receipts is open to finance and the Board.")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the URL's filters and page to the server", async () => {
    mockSearch = new URLSearchParams("retailer=made&from=2026-01-01&to=2026-12-31&minCents=100&maxCents=9000&state=rejected&page=3");
    renderAs({ isFinance: true });
    await screen.findByText("Made-up Hardware");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/receipts?retailer=made&from=2026-01-01&to=2026-12-31&minCents=100&maxCents=9000&state=rejected&page=3&limit=50");
  });

  it("writes the typed filters to the URL in cents, back on the first page", async () => {
    renderAs({ isFinance: true });
    fireEvent.change(screen.getByLabelText("Retailer"), { target: { value: "made" } });
    fireEvent.change(screen.getByLabelText("Total from ($)"), { target: { value: "12.34" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(mockReplace).toHaveBeenCalledWith("/receipts/all?retailer=made&minCents=1234", { scroll: false });
  });
});
