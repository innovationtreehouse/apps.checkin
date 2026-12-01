jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { renderWithProviders, setSession, resetRtl } from "@/test-helpers/rtl";
import ApplicationsWithNoYearPage from "../page";

const PATH = "/api/membership-ops/applications-with-no-year";

const ROW_12 = { id: 12, kind: "RENEWAL", paidAt: "2025-07-30T15:00:00.000Z", shopifyOrderId: "777", orgMembership: { household: { id: 40, name: "Rivera" } } };
const ROW_13 = { id: 13, kind: "INITIAL", paidAt: "2026-02-10T15:00:00.000Z", shopifyOrderId: null, orgMembership: { household: { id: 41, name: "Okafor" } } };
const YEARS = [{ membershipYear: 2024 }, { membershipYear: 2025 }, { membershipYear: 2026 }];

type Reply = { status: number; body: unknown };

/** A fetch stub: GET answers the current list; each POST takes the next queued reply. */
function stubFetch(list: () => unknown, posts: Reply[]) {
  const fn = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const reply: Reply = init?.method === "POST" ? posts.shift() ?? { status: 500, body: {} } : url.includes(PATH) ? { status: 200, body: list() } : { status: 404, body: {} };
    return { ok: reply.status < 400, status: reply.status, json: async () => reply.body, text: async () => JSON.stringify(reply.body) } as Response;
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

async function pickYear(processId: number, label: string) {
  fireEvent.click(await screen.findByRole("textbox", { name: `Year for application #${processId}` }));
  fireEvent.click(await screen.findByRole("option", { name: label }));
}

const shownNotices = () => (notifications.show as jest.Mock).mock.calls.map(([n]) => n as { color?: string; message?: unknown; autoClose?: unknown; title?: unknown });

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
  setSession({ id: 7, isBoardMember: true });
});

describe("membership-ops/applications-with-no-year page", () => {
  it("lists each application's household, kind, paid date and order", async () => {
    stubFetch(() => ({ OrgMembershipProcess: [ROW_12, ROW_13], MembershipYearVariant: YEARS }), []);
    renderWithProviders(<ApplicationsWithNoYearPage />);

    expect(await screen.findByText("Rivera (#40)")).toBeInTheDocument();
    const [, first, second] = screen.getAllByRole("row").map((r) => r.textContent ?? "");
    expect(first).toContain("Renewal");
    expect(first).toContain("777");
    expect(second).toContain("Okafor (#41)");
    expect(second).toContain("Join");
    expect(second).toContain("—");
  });

  it("offers only the years the server sends, with Set disabled until one is picked", async () => {
    stubFetch(() => ({ OrgMembershipProcess: [ROW_12], MembershipYearVariant: YEARS }), []);
    renderWithProviders(<ApplicationsWithNoYearPage />);

    const set = await screen.findByRole("button", { name: "Set" });
    expect(set).toBeDisabled();
    fireEvent.click(screen.getByRole("textbox", { name: "Year for application #12" }));
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["2024-2025", "2025-2026", "2026-2027"]);
  });

  it("sets the picked year and drops the row from the list", async () => {
    let rows = [ROW_12, ROW_13];
    const fetchMock = stubFetch(() => ({ OrgMembershipProcess: rows, MembershipYearVariant: YEARS }), [{ status: 200, body: { id: 12, appliesToYear: 2024 } }]);
    renderWithProviders(<ApplicationsWithNoYearPage />);

    await pickYear(12, "2024-2025");
    rows = [ROW_13];
    fireEvent.click(screen.getAllByRole("button", { name: "Set" })[0]);

    await waitFor(() => expect(screen.queryByText("Rivera (#40)")).not.toBeInTheDocument());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ processId: 12, year: 2024 });
    expect(screen.getByText("Okafor (#41)")).toBeInTheDocument();
  });

  it("shows a red chip that stays open when the row already has a year", async () => {
    const message = "Application #12 already has the year 2025-2026. Reload the list.";
    stubFetch(() => ({ OrgMembershipProcess: [ROW_12], MembershipYearVariant: YEARS }), [{ status: 409, body: { error: message } }]);
    renderWithProviders(<ApplicationsWithNoYearPage />);

    await pickYear(12, "2024-2025");
    fireEvent.click(screen.getByRole("button", { name: "Set" }));

    await waitFor(() => expect(shownNotices().some((n) => n.color === "red")).toBe(true));
    const chip = shownNotices().find((n) => n.color === "red");
    expect(chip?.message).toBe(message);
    expect(chip?.autoClose).toBe(false);
  });

  it("says when every paid application has a year", async () => {
    stubFetch(() => ({ OrgMembershipProcess: [], MembershipYearVariant: YEARS }), []);
    renderWithProviders(<ApplicationsWithNoYearPage />);
    expect(await screen.findByText("Every paid application has a year.")).toBeInTheDocument();
  });

  it("says why no year can be set when the server offers none", async () => {
    stubFetch(() => ({ OrgMembershipProcess: [ROW_12], MembershipYearVariant: [] }), []);
    renderWithProviders(<ApplicationsWithNoYearPage />);
    expect(await screen.findByText(/No year can be set/)).toBeInTheDocument();
  });
});
