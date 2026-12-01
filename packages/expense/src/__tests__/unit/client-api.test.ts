/** The client write helper: a success refreshes the nav counts and says so; a refusal stays on screen and reports false. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError, notifyNavCounts, showError, showSuccess, useViewer, type Viewer } from "@checkin/component-ui";

const client = vi.hoisted(() => ({ api: vi.fn(), useLoad: vi.fn() }));

vi.mock("@checkin/component-ui", async (actual) => ({
  ...(await actual<typeof import("@checkin/component-ui")>()),
  createClient: () => client,
  notifyNavCounts: vi.fn(),
  showError: vi.fn(),
  showSuccess: vi.fn(),
  useViewer: vi.fn(),
}));

const { send, useBuckets, useRoles } = await import("../../components/api");

const viewer = (over: Partial<Viewer>): Viewer => ({ id: 1, ageBand: "adult", isFinance: false, isBoardMember: false, isOperations: false, isInventoryManager: false, ...over });

beforeEach(() => vi.clearAllMocks());

describe("send", () => {
  it("sends the body as JSON, refreshes the nav counts, and shows the success", async () => {
    client.api.mockResolvedValueOnce({});
    expect(await send("/holds/4/release", "POST", { reason: "ok" }, "Released")).toBe(true);
    expect(client.api).toHaveBeenCalledWith("/holds/4/release", { method: "POST", body: JSON.stringify({ reason: "ok" }) });
    expect(notifyNavCounts).toHaveBeenCalledOnce();
    expect(showSuccess).toHaveBeenCalledWith("Released");
    expect(showError).not.toHaveBeenCalled();
  });

  it("shows a refusal's message, leaves the counts alone, and reports false", async () => {
    client.api.mockRejectedValueOnce(new HttpError("Only finance can release a hold", 403));
    expect(await send("/holds/4/release", "POST", {}, "Released")).toBe(false);
    expect(showError).toHaveBeenCalledWith("Only finance can release a hold");
    expect(notifyNavCounts).not.toHaveBeenCalled();
    expect(showSuccess).not.toHaveBeenCalled();
  });
});

describe("viewer helpers", () => {
  it("reads the finance and board roles, false without a viewer", () => {
    vi.mocked(useViewer).mockReturnValueOnce(viewer({ isFinance: true }));
    expect(useRoles()).toEqual({ isFinance: true, isBoard: false });
    vi.mocked(useViewer).mockReturnValueOnce(null);
    expect(useRoles()).toEqual({ isFinance: false, isBoard: false });
  });

  it("loads buckets only when enabled, offering the live ones", () => {
    client.useLoad.mockReturnValueOnce({ data: [{ id: 1, name: "Robotics", archivedAt: null }, { id: 2, name: "Old", archivedAt: "2026-01-01" }] });
    expect(useBuckets(true)).toEqual([{ value: "1", label: "Robotics" }]);
    expect(client.useLoad).toHaveBeenLastCalledWith("/local-owners");
    client.useLoad.mockReturnValueOnce({ data: null });
    expect(useBuckets(false)).toEqual([]);
    expect(client.useLoad).toHaveBeenLastCalledWith(null);
  });
});
