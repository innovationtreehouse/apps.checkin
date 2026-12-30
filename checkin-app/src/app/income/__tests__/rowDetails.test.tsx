jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QUICKBOOKS_UNSURE } from "@checkin/quickbooks/accountTypes";
import { mockFetchJson, pressFromKeyboard, renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";
import Payouts from "../payouts/page";
import Reconciliation from "../reconciliation/page";

beforeEach(() => {
  resetRtl();
  setSession({ id: 1, isFinance: true });
});

it("opens a payout's detail from the keyboard", async () => {
  mockFetchJson({
    "/payouts/": { IncomeBalanceTxnView: [], PayoutReconciliation: null },
    "/payouts": [{ payoutGid: "gid-1", issuedAt: "2026-11-02T00:00:00.000Z", status: "PAID", netCents: 1000, currency: "USD", source: "api" }],
  });
  renderWithProviders(<Payouts />);
  pressFromKeyboard(await screen.findByRole("button", { name: "Details" }));
  expect(await screen.findByText(/not reconciled yet/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Hide" })).toBeInTheDocument();
});

it("opens a reconciliation row from the keyboard", async () => {
  mockFetchJson({
    "/reconciliation/count": { total: 1 },
    "/candidates": [],
    "/reconciliation": [{ id: 3, payoutGid: "gid-1", payoutDate: "2026-11-02", payoutNetCents: 1000, status: "OPEN", kind: "NO_DEPOSIT", source: "api", reason: null, qbFaultText: null, qbNote: null }],
  });
  renderWithProviders(<Reconciliation />);
  pressFromKeyboard(await screen.findByRole("button", { name: "Resolve" }));
  expect(await screen.findByRole("button", { name: "Close" })).toBeInTheDocument();
});

it("skips a payout with a basis and a reason, and offers to skip anyway only once the app can't tell whether it booked it", async () => {
  const CHECKED = "I checked QuickBooks; skip anyway";
  const answers = [
    { status: 409, body: { error: "Already resolved" } },
    { status: 503, body: { error: "QuickBooks is not connected", code: QUICKBOOKS_UNSURE } },
    { status: 200, body: {} },
  ];
  const reads = mockFetchJson({
    "/reconciliation/count": { total: 1 },
    "/candidates": [],
    "/reconciliation": [{ id: 3, payoutGid: "gid-1", payoutDate: "2026-11-02", payoutNetCents: 1000, status: "OPEN", kind: "POST_FAILED", source: "shopify", reason: null, qbFaultText: null, qbNote: null }],
  });
  const sent: unknown[] = [];
  global.fetch = async (input, init) => {
    if (init?.method !== "POST") return reads(input, init);
    sent.push(JSON.parse(String(init.body)));
    const { status, body } = answers[sent.length - 1];
    return { ok: status === 200, status, headers: new Headers(), text: async () => JSON.stringify(body) } as Response;
  };
  renderWithProviders(<Reconciliation />);
  fireEvent.click(await screen.findByRole("button", { name: "Resolve" }));

  const skip = screen.getByRole("button", { name: "Skip" });
  fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: "Paid back" } });
  expect(skip).toBeDisabled();
  fireEvent.click(screen.getByLabelText("Shouldn't be booked"));
  fireEvent.click(skip);
  await waitFor(() => expect(sent).toEqual([{ action: "dismiss", basis: "not_to_book", reason: "Paid back" }]));
  await waitFor(() => expect(skip).toBeEnabled());
  expect(screen.queryByLabelText(CHECKED)).toBeNull();

  fireEvent.click(skip);
  fireEvent.click(await screen.findByLabelText(CHECKED));
  await waitFor(() => expect(skip).toBeEnabled());
  fireEvent.click(skip);
  await waitFor(() => expect(sent.at(-1)).toEqual({ action: "dismiss", basis: "not_to_book", reason: "Paid back", checkedQuickBooks: true }));
});
