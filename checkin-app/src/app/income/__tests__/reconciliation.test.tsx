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

afterEach(() => {
  jest.clearAllMocks();
  mockLoads["/reconciliation"] = [OPEN_ROW];
});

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

describe.each([
  ["Retry create", "retry", { ...OPEN_ROW, kind: "POST_FAILED", reason: "QuickBooks refused: code 6000 (request r1)" }],
  ["Retry create", "retry", { ...OPEN_ROW, kind: "OVER_CAP" }],
  ["Book it", "book", OPEN_ROW],
])("Income reconciliation: what %s (%s) did to the payout", (button, action, listed) => {
  const press = async (saved: Record<string, unknown>) => {
    mockLoads["/reconciliation"] = [listed];
    mockApi.mockResolvedValue({ ...listed, reason: null, qbNote: null, ...saved });
    openRow();
    fireEvent.click(screen.getByRole("button", { name: button }));
    await listReloaded();
    expect(mockApi).toHaveBeenCalledWith("/reconciliation/7/resolve", { method: "POST", body: JSON.stringify({ action }) });
    expect(notifications.show).toHaveBeenCalledTimes(1);
  };

  it.each([
    ["POSTED", "Booked"],
    ["MATCHED", "Matched to a deposit already in QuickBooks"],
    ["RESOLVED", "The payout was already settled"],
  ])(`a ${listed.kind} payout that comes back %s says "%s"`, async (status, message) => {
    await press({ status, kind: null });
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message, color: "green" }));
  });

  it.each([
    [
      "a note",
      { kind: "NO_DEPOSIT", qbNote: "dated in closed books in QuickBooks; it can only be matched or skipped" },
      "dated in closed books in QuickBooks; it can only be matched or skipped",
    ],
    [
      "a reason, ahead of its note and without QuickBooks' own text",
      { kind: "POST_FAILED", reason: "QuickBooks refused: code 6240 (request r2)", qbNote: "app entry 5 may need voiding", qbFaultText: "Duplicate Name" },
      "QuickBooks refused: code 6240 (request r2)",
    ],
    ["neither, by its kind", { kind: "AMBIGUOUS_DEPOSIT" }, "More than one deposit could be this payout"],
    [
      "neither, still over the cap",
      { kind: "OVER_CAP" },
      "it is being posted, its payout changed, or a books-map role it needs has no account",
    ],
  ])(`a ${listed.kind} payout still open with %s says it was not booked and why, until dismissed`, async (_name, saved, why) => {
    await press({ status: "OPEN", ...saved });
    expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ message: `The payout was not booked: ${why}`, color: "red", autoClose: false }),
    );
  });
});
