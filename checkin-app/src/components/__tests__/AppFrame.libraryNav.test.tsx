jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
jest.mock("@/hooks/useTodoCounts", () => ({ useTodoCounts: jest.fn(() => null), useTodoCountsRefresh: jest.fn() }));

import { screen } from "@testing-library/react";
import { renderWithProviders, setSession, setPathname, resetRtl } from "@/test-helpers/rtl";
import { useTodoCounts } from "@/hooks/useTodoCounts";
import { LIBRARY_KEYS } from "@/lib/libraryRelease";
import type { TodoCounts } from "@/lib/nav/todoCounts";
import AppFrame from "../AppFrame";

const mockedUseTodoCounts = useTodoCounts as jest.Mock;

beforeEach(() => {
  resetRtl();
  mockedUseTodoCounts.mockReturnValue(counts());
});

const counts = (extra: Partial<Pick<TodoCounts, "lead" | "libraries" | "releasedLibraries">> = {}): TodoCounts => ({
  member: { household: [], programs: [], programsAwaitingFinance: 0 },
  building: 0,
  buildingHousehold: 0,
  buildingReachable: true,
  activePrograms: 0,
  releasedLibraries: [...LIBRARY_KEYS],
  ...extra,
});

const renderFrame = () => renderWithProviders(<AppFrame>{<div>PAGE</div>}</AppFrame>);
const hrefOf = (label: string) => screen.getByText(label).closest("a")?.getAttribute("href");

describe("AppFrame library nav slots", () => {
  it("Board: Revenue Ops (legacy first), Finance, Inventory", () => {
    setSession({ id: 1, isBoardMember: true });
    renderFrame();
    expect(hrefOf("Revenue Ops")).toBe("/finance-ops/payment-plan");
    expect(hrefOf("Finance")).toBe("/finance/review");
    expect(hrefOf("Inventory")).toBe("/catalog/items");
    expect(hrefOf("My Receipts")).toBe("/receipts");
    expect(screen.queryByText("Programs I Lead")).not.toBeInTheDocument();
  });

  it("FINANCE-only: Revenue Ops lands on the program payment plan; Inventory lands on the catalog (a role holder is a catalog viewer)", () => {
    setSession({ id: 2, isFinance: true });
    renderFrame();
    expect(hrefOf("Revenue Ops")).toBe("/finance-ops/payment-plan");
    expect(hrefOf("Finance")).toBe("/finance/review");
    expect(hrefOf("Inventory")).toBe("/catalog/items");
  });

  it("program lead: Programs I Lead and Inventory, no Ops sections", () => {
    setSession({ id: 3, programsLed: [9], ageBand: "adult", isActiveOrgMember: true });
    mockedUseTodoCounts.mockReturnValue(counts({ lead: { programs: [{ id: 9, name: "P", totalEnrolled: 0, unpaid: 0, reserved: 0, pending: [], upcoming: [] }] } }));
    renderFrame();
    expect(hrefOf("Programs I Lead")).toBe("/programs-i-lead");
    expect(hrefOf("Inventory")).toBe("/catalog/items");
    expect(screen.queryByText("Revenue Ops")).not.toBeInTheDocument();
    expect(screen.queryByText("Finance")).not.toBeInTheDocument();
  });

  it("catalog viewer (keyholder): Inventory and My Receipts right after My Activities", () => {
    setSession({ id: 4, isKeyholder: true });
    renderFrame();
    expect(hrefOf("Inventory")).toBe("/catalog/items");
    expect(hrefOf("My Receipts")).toBe("/receipts");
    const labels = screen.getAllByRole("link").map((a) => a.textContent);
    expect(labels.indexOf("My Receipts")).toBe(labels.indexOf("My Activities") + 1);
    expect(screen.queryByText("Revenue Ops")).not.toBeInTheDocument();
  });

  it("active youth program volunteer: Inventory", () => {
    setSession({ id: 7, ageBand: "youth", isProgramVolunteer: true, isActiveOrgMember: true });
    renderFrame();
    expect(hrefOf("Inventory")).toBe("/catalog/items");
  });

  it("program volunteer without an ACTIVE membership: no Inventory", () => {
    setSession({ id: 8, ageBand: "adult", isProgramVolunteer: true, isActiveOrgMember: false });
    renderFrame();
    expect(screen.queryByText("Inventory")).not.toBeInTheDocument();
  });

  it("hides an unreleased library's tab from non-Board and keeps it for Board", () => {
    mockedUseTodoCounts.mockReturnValue(counts({ releasedLibraries: ["catalog", "local-inventory"] }));
    setSession({ id: 2, isFinance: true });
    const { unmount } = renderFrame();
    expect(hrefOf("Revenue Ops")).toBe("/finance-ops/payment-plan");
    expect(screen.queryByText("Finance")).not.toBeInTheDocument();
    unmount();
    setSession({ id: 1, isBoardMember: true });
    renderFrame();
    expect(hrefOf("Finance")).toBe("/finance/review");
  });

  it("FINANCE with only workflow-mapping released: Inventory lands on Part mapping", () => {
    mockedUseTodoCounts.mockReturnValue(counts({ releasedLibraries: ["workflow-mapping"] }));
    setSession({ id: 2, isFinance: true });
    renderFrame();
    expect(hrefOf("Inventory")).toBe("/inventory/receiving");
  });

  it("plain member: none of the library entries", () => {
    setSession({ id: 5 });
    renderFrame();
    for (const label of ["Inventory", "Revenue Ops", "Finance", "My Receipts", "Programs I Lead"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  it("folds a library tab's pill into its section entry and highlights the entry on its routes", () => {
    setSession({ id: 2, isFinance: true });
    setPathname("/expense/expenses/42");
    mockedUseTodoCounts.mockReturnValue(counts({ libraries: { expense: { financeQueue: 2 }, receipt: { awaitingFinance: 1 } } }));
    renderFrame();
    expect(screen.getByLabelText("3 items wait on you in Finance review")).toHaveTextContent("3");
    expect(screen.getByText("Finance").closest("a")).toHaveAttribute("data-active", "true");
    expect(screen.getByText("Revenue Ops").closest("a")).not.toHaveAttribute("data-active");
  });

  it("shows 99+ on the Finance review pill past its ceiling", () => {
    setSession({ id: 2, isFinance: true });
    mockedUseTodoCounts.mockReturnValue(counts({ libraries: { expense: { financeQueue: 100 }, receipt: { awaitingFinance: 0 } } }));
    renderFrame();
    expect(screen.getByLabelText("More than 99 items wait on you in Finance review")).toHaveTextContent(/^99\+$/);
  });

  it.each([
    ["FINANCE", "/income/reconciliation", { id: 2, isFinance: true }],
    ["FINANCE", "/income/exclusions", { id: 2, isFinance: true }],
    ["Board", "/income/payouts", { id: 1, isBoardMember: true }],
    ["Board", "/finance-ops/payments", { id: 1, isBoardMember: true }],
    ["FINANCE", "/finance-ops/payments", { id: 2, isFinance: true }],
  ])("%s: highlights Revenue Ops on a grouped tab's sub-page %s", (_who, pathname, user) => {
    setSession(user);
    setPathname(pathname);
    renderFrame();
    expect(screen.getByText("Revenue Ops").closest("a")).toHaveAttribute("data-active", "true");
  });
});
