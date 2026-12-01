/** The client's role checks mirror the write routes' gates, and a receipt's colour follows its state. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useViewer, type Viewer } from "@checkin/component-ui";

vi.mock("@checkin/component-ui", async (actual) => ({
  ...(await actual<typeof import("@checkin/component-ui")>()),
  createClient: () => ({ api: vi.fn(), useLoad: vi.fn() }),
  useViewer: vi.fn(),
}));

const { stateColor, useCanCloseOut, useCanManage } = await import("../../components/api");

const viewer = (over: Partial<Viewer>): Viewer => ({ id: 1, ageBand: "adult", isFinance: false, isBoardMember: false, isOperations: false, isInventoryManager: false, ...over });
const viewing = (over: Partial<Viewer> | null) => vi.mocked(useViewer).mockReturnValue(over && viewer(over));

beforeEach(() => vi.clearAllMocks());

describe("role checks", () => {
  it("lets only an inventory manager manage lines", () => {
    viewing({ isInventoryManager: true });
    expect(useCanManage()).toBe(true);
    viewing({ isBoardMember: true });
    expect(useCanManage()).toBe(false);
    viewing(null);
    expect(useCanManage()).toBe(false);
  });

  it("lets an inventory manager or a board member close out", () => {
    viewing({ isInventoryManager: true });
    expect(useCanCloseOut()).toBe(true);
    viewing({ isBoardMember: true });
    expect(useCanCloseOut()).toBe(true);
    viewing({ isFinance: true });
    expect(useCanCloseOut()).toBe(false);
    viewing(null);
    expect(useCanCloseOut()).toBe(false);
  });
});

describe("stateColor", () => {
  it("is green for a resolved receipt, grey while lines are on backorder, and grey for an unknown state", () => {
    expect(stateColor("resolved", 0)).toBe("green");
    expect(stateColor("resolved", 2)).toBe("gray");
    expect(stateColor("apply_failed", 0)).toBe("red");
    expect(stateColor("bogus", 0)).toBe("gray");
  });
});
