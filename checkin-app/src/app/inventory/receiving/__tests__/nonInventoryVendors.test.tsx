import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import ReceivingPage from "@checkin/workflow-mapping/pages/receiving";

jest.mock("next/navigation", () => ({ useRouter: () => ({ replace: jest.fn() }), useSearchParams: () => new URLSearchParams() }));
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
let mockIsManager = true;
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: 1, isInventoryManager: mockIsManager } } }) }));

const mockApi = jest.fn();
const vendors = [{ id: 3, vendorName: "Duke Energy, Inc.", addedByName: "Pat", createdAt: "2026-12-01T00:00:00Z" }];
jest.mock("@checkin/workflow-mapping/components/api", () => ({
  ...jest.requireActual("@checkin/workflow-mapping/components/api"),
  api: (...args: unknown[]) => mockApi(...args),
  useLoad: (path: string) => ({
    data: path === "/non-inventory-vendors" ? vendors : path === "/receipts/counts" ? { pending_review: 0, apply_failed: 0, applying: 0 } : [],
    error: null,
    reload: jest.fn(),
  }),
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

beforeEach(() => {
  jest.clearAllMocks();
  mockIsManager = true;
});

const wrap = () => render(<MantineProvider><ReceivingPage /></MantineProvider>);

it("lists each vendor by the name a receipt gave it, with who added it", () => {
  wrap();
  const row = screen.getByRole("row", { name: /Duke Energy, Inc\./ });
  expect(within(row).getByText("Pat")).toBeInTheDocument();
});

it("Remove asks first, naming the vendor, and unlists it once confirmed", async () => {
  mockApi.mockResolvedValue(null);
  wrap();
  fireEvent.click(within(screen.getByRole("row", { name: /Duke Energy/ })).getByRole("button", { name: "Remove" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove this vendor from the list?" });
  expect(dialog).toHaveTextContent("New receipts from Duke Energy, Inc. will come to part mapping again");
  expect(mockApi).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(mockApi).toHaveBeenCalledWith("/non-inventory-vendors/3", { method: "DELETE" }));
});

it("offers no Remove to a viewer who isn't an inventory manager", () => {
  mockIsManager = false;
  wrap();
  expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
});
