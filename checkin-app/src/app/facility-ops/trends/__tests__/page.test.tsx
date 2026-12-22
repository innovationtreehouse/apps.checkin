// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import ParticipationTrendsPage from "../page";

beforeAll(() => {
  // jsdom has no scrollIntoView, which Mantine's combobox calls on open with a value picked.
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
});

beforeEach(() => resetRtl());

const trendsData = {
  buckets: [
    { label: "Jan 2026", periodStart: "2026-01-01", uniqueNotEnrolled: 3, uniqueParticipants: 5, totalNotEnrolledHours: 12.5, totalParticipantHours: 0.5, structuredHours: 8, unstructuredHours: 4.5, bySource: { SCANNER: 9, WEB: 4 } },
  ],
  totals: { label: "Total", periodStart: "", uniqueNotEnrolled: 3, uniqueParticipants: 5, totalNotEnrolledHours: 12.5, totalParticipantHours: 0.5, structuredHours: 8, unstructuredHours: 4.5, bySource: { SCANNER: 9, WEB: 4 } },
};

function mockRoutes() {
  return mockFetchJson({
    "/api/programs": [{ id: 1, name: "Robotics" }],
    "/api/facility/trends": trendsData,
  });
}

describe("facility-ops/trends page", () => {
  it("loads and renders period totals and the bucket table", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockRoutes();
    renderWithProviders(<ParticipationTrendsPage />);

    expect(await screen.findByText("Jan 2026")).toBeInTheDocument();
    expect(screen.getAllByText("Not enrolled")).toHaveLength(2); // stat card and table header
    expect(screen.getAllByText("3").length).toBeGreaterThan(0); // uniqueNotEnrolled, in both the stat card and table
    expect(screen.getAllByText("30m").length).toBeGreaterThan(0); // totalParticipantHours 0.5h -> "30m"
  });

  it("admits an operations user", async () => {
    setSession({ id: 5, isOperations: true });
    mockRoutes();
    renderWithProviders(<ParticipationTrendsPage />);

    expect(await screen.findByText("Jan 2026")).toBeInTheDocument();
  });

  it("re-fetches trends when the period changes", async () => {
    setSession({ id: 1, isBoardMember: true });
    const fetchMock = mockRoutes();
    renderWithProviders(<ParticipationTrendsPage />);
    await screen.findByText("Jan 2026");

    fireEvent.click(screen.getByText("Week"));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("period=week"), expect.anything()),
    );
  });

  it("keeps the controls and shows the failure, not an empty table, when the load fails", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ "/api/programs": [] });
    renderWithProviders(<ParticipationTrendsPage />);

    expect(await screen.findByText("Couldn't load the trends")).toBeInTheDocument();
    expect(screen.getByText("Week")).toBeInTheDocument();
    expect(screen.queryByText("No visit data found for this time range.")).not.toBeInTheDocument();
  });

  it("shows the source-breakdown table only once the toggle is switched on", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockRoutes();
    renderWithProviders(<ParticipationTrendsPage />);
    await screen.findByText("Jan 2026");

    expect(screen.queryByText("Scanner")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Show hours by source"));

    expect(await screen.findByText("Scanner")).toBeInTheDocument();
    expect(screen.getByText("Web (legacy)")).toBeInTheDocument();
  });

  async function pickerOptions() {
    fireEvent.click(screen.getByDisplayValue("All Programs (Aggregate)"));
    return (await screen.findAllByRole("option")).map((option) => option.textContent);
  }

  it("offers exactly the programs the program list returns to the viewer, after the aggregate", async () => {
    setSession({ id: 5, isOperations: true });
    mockFetchJson({
      "/api/programs": [{ id: 1, name: "Robotics" }, { id: 2, name: "Woodworking" }],
      "/api/facility/trends": trendsData,
    });
    renderWithProviders(<ParticipationTrendsPage />);
    await screen.findByText("Jan 2026");

    expect(await pickerOptions()).toEqual(["All Programs (Aggregate)", "Robotics", "Woodworking"]);
  });

  it("offers only the aggregate and still shows the figures when the program list fails", async () => {
    setSession({ id: 1, isBoardMember: true });
    const fetchMock = mockFetchJson({ "/api/facility/trends": trendsData });
    renderWithProviders(<ParticipationTrendsPage />);

    expect(await screen.findByText("Jan 2026")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/programs", expect.anything());
    expect(await pickerOptions()).toEqual(["All Programs (Aggregate)"]);
    expect(screen.queryByText("Couldn't load the trends")).not.toBeInTheDocument();
  });

  it("says no visit data was found when the range holds no completed visit", async () => {
    setSession({ id: 1, isBoardMember: true });
    const emptyTotals = { label: "Total", periodStart: "", uniqueNotEnrolled: 0, uniqueParticipants: 0, totalNotEnrolledHours: 0, totalParticipantHours: 0, structuredHours: 0, unstructuredHours: 0, bySource: {} };
    mockFetchJson({ "/api/programs": [], "/api/facility/trends": { buckets: [], totals: emptyTotals } });
    renderWithProviders(<ParticipationTrendsPage />);

    expect(await screen.findByText("No visit data found for this time range.")).toBeInTheDocument();
  });
});
