import { screen, within } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl } from "@/test-helpers/rtl";
import type { FaultCodeRow } from "@/lib/quickbooks/faultCodeLines";
import QboCodesPage from "../page";

const ROUTE = "/api/quickbooks/fault-codes";
const EMPTY = "QuickBooks hasn't refused anything yet.";
const codes: FaultCodeRow[] = [
  { code: "6000", kind: "data", count: 1, firstSeenAt: "2026-10-03T17:00:00.000Z", lastSeenAt: "2026-10-05T17:00:00.000Z", lastLane: "income" },
  { code: "6000", kind: "bug", count: 3, firstSeenAt: "2026-10-04T17:00:00.000Z", lastSeenAt: "2026-10-09T17:00:00.000Z", lastLane: "expense" },
  { code: "3100", kind: "connection", count: 2, firstSeenAt: "2026-10-06T17:00:00.000Z", lastSeenAt: "2026-10-06T17:00:00.000Z", lastLane: "income" },
];

beforeEach(() => resetRtl());

describe("QuickBooks codes page", () => {
  it("shows one line per code with how often it was sorted each way, its total, its dates and its latest lane", async () => {
    mockFetchJson({ [ROUTE]: { codes } });
    renderWithProviders(<QboCodesPage />);

    const line = (await screen.findByRole("cell", { name: "6000" })).closest("tr");
    if (!line) throw new Error("the code is not in a table row");
    const cells = within(line).getAllByRole("cell");
    expect(within(cells[1]).getByText("bug 3")).toBeInTheDocument();
    expect(within(cells[1]).getByText("data 1")).toBeInTheDocument();
    expect(cells[2]).toHaveTextContent("4");
    expect(cells[3]).toHaveTextContent("Oct 3, 2026");
    expect(cells[4]).toHaveTextContent("Oct 9");
    expect(cells[5]).toHaveTextContent("expense");
    // The heading row, and one line for each of the two codes.
    expect(screen.getAllByRole("row")).toHaveLength(3);
  });

  it("says QuickBooks has refused nothing when no code is stored", async () => {
    mockFetchJson({ [ROUTE]: { codes: [] } });
    renderWithProviders(<QboCodesPage />);

    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  });

  it("shows the failure, not that QuickBooks has refused nothing, when the load fails", async () => {
    mockFetchJson({});
    renderWithProviders(<QboCodesPage />);

    expect(await screen.findByText("Couldn't load the QuickBooks codes")).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });
});
