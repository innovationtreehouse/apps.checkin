jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { screen } from "@testing-library/react";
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
