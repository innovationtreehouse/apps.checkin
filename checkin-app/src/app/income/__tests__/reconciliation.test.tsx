import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import ReconciliationPage from "@checkin/income/pages/reconciliation";

const OPEN_ROW = {
  id: 7, source: "shopify", payoutGid: "gid://shopify/ShopifyPaymentsPayout/7", payoutDate: "2026-03-02", payoutNetCents: 12_500,
  status: "OPEN", kind: "NO_DEPOSIT", reason: null, qbNote: null,
};
const LINKED_NOTE = "The app had already booked this payout as deposit 901; it is linked to that deposit and your action was not applied";

const mockLoads: Record<string, unknown> = {
  "/reconciliation": [OPEN_ROW],
  "/reconciliation/count": { total: 1 },
  "/reconciliation/7/candidates": [{ id: "555", txnDate: "2026-03-03", totalCents: 12_500, depositToAccount: "35" }],
};
const mockApi = jest.fn();
const mockReload = jest.fn();

jest.mock("@checkin/income/components/api", () => ({
  useIsFinance: () => true,
  useLoad: (path: string) => ({ data: mockLoads[path] ?? null, error: null, reload: () => mockReload(path) }),
  api: (...args: unknown[]) => mockApi(...args),
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
});

afterEach(() => jest.clearAllMocks());

const openRow = () => {
  render(<MantineProvider><ReconciliationPage /></MantineProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
};

const match = () => {
  openRow();
  fireEvent.click(screen.getByRole("button", { name: "Match" }));
};

const skip = () => {
  openRow();
  fireEvent.click(screen.getByLabelText("Booked by hand in QuickBooks"));
  fireEvent.change(screen.getByRole("textbox", { name: /^Reason/ }), { target: { value: "Entered on Monday" } });
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
};

const listReloaded = () =>
  waitFor(() => {
    expect(mockReload).toHaveBeenCalledWith("/reconciliation");
    expect(mockReload).toHaveBeenCalledWith("/reconciliation/count");
  });

describe("Income reconciliation: what a match or skip saved", () => {
  it.each([
    ["match", match, "Matched", { action: "match", depositId: "555" }],
    ["skip", skip, "Skipped", { action: "dismiss", basis: "booked_by_hand", reason: "Entered on Monday" }],
  ])("a %s that was applied says so and reloads the list", async (_name, press, message, sent) => {
    mockApi.mockResolvedValue({ ...OPEN_ROW, status: "RESOLVED", kind: null });
    press();
    await listReloaded();
    expect(mockApi).toHaveBeenCalledWith("/reconciliation/7/resolve", { method: "POST", body: JSON.stringify(sent) });
    expect(notifications.show).toHaveBeenCalledTimes(1);
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message, color: "green" }));
  });

  it.each([
    ["match", match, LINKED_NOTE, LINKED_NOTE],
    ["skip", skip, LINKED_NOTE, LINKED_NOTE],
    ["match with no note", match, null, "The app had already booked this payout; it is linked to the app's own deposit and your action was not applied"],
  ])("a %s that linked the app's own deposit says only that, until dismissed, and reloads the list", async (_name, press, qbNote, message) => {
    mockApi.mockResolvedValue({ ...OPEN_ROW, status: "POSTED", kind: null, qbNote });
    press();
    await listReloaded();
    expect(notifications.show).toHaveBeenCalledTimes(1);
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message, color: "yellow", autoClose: false }));
  });
});
