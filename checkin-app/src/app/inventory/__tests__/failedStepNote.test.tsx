import { screen } from "@testing-library/react";
import { renderWithProviders, resetRtl } from "@/test-helpers/rtl";
import OrgEventsPage from "@checkin/local-inventory/pages/orgEvents";
import ProvisionalItemsPage from "@checkin/local-inventory/pages/provisionalItems";

const NOTE =
  "These steps failed. Each one goes to the Problems list in System Status, where a sysadmin will retry, fix or dismiss it.";
let data: Record<string, unknown> = {};

jest.mock("@checkin/local-inventory/components/api", () => ({
  ...jest.requireActual("@checkin/local-inventory/components/api"),
  useLoad: (path: string) => ({ data: data[path] ?? [], error: null, reload: jest.fn() }),
}));

const event = (status: string, failureReason: string | null) => ({
  id: 1, eventType: "provisional_approved", payload: "{}", receivedAt: "2026-10-01T12:00:00Z", status, failureReason,
});
const provisional = (reconcileFirstFailedAt: string | null) => ({
  id: 1, provisionalGtin13: "0200000000011", name: "Widget", status: "pending", resolvedToGtin13: null,
  reviewedAt: null, reconcileFirstFailedAt, reconcileLastError: reconcileFirstFailedAt && "stock row locked",
});

beforeEach(() => {
  resetRtl();
  data = {};
});

describe("received org events", () => {
  it("keeps the failure text and says where the failed event is retried", () => {
    data["/received-org-events"] = [event("failed", "catalog item missing")];
    renderWithProviders(<OrgEventsPage />);
    expect(screen.getByText("catalog item missing")).toBeInTheDocument();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("shows no note when nothing failed", () => {
    data["/received-org-events"] = [event("processed", null)];
    renderWithProviders(<OrgEventsPage />);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});

describe("provisional part map", () => {
  it("keeps the error and says where a catalog decision that was not applied is retried", () => {
    data["/provisional-items"] = [provisional("2026-10-01T12:00:00Z")];
    renderWithProviders(<ProvisionalItemsPage />);
    expect(screen.getByText("stock row locked")).toBeInTheDocument();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("shows no note when every decision was applied", () => {
    data["/provisional-items"] = [provisional(null)];
    renderWithProviders(<ProvisionalItemsPage />);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});
