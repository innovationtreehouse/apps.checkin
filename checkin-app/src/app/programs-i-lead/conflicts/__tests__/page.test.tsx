// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ModalsProvider } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import ConflictsPage from "../page";

beforeEach(() => { resetRtl(); jest.mocked(notifications.show).mockClear(); });

const conflicts = [
  {
    participantId: 1,
    eventId: 10,
    participantName: "Alice Kid",
    eventName: "Session 1",
    visits: [
      { id: 100, arrivedAt: "2026-02-01T18:00:00.000Z", departedAt: "2026-02-01T19:00:00.000Z", arrivedVia: "SCANNER", departedVia: "SCANNER", associatedEventId: 10 },
      { id: 101, arrivedAt: "2026-02-01T18:05:00.000Z", departedAt: null, arrivedVia: "WEB", departedVia: null, associatedEventId: null },
    ],
  },
];

describe("ConflictsPage", () => {
  it("shows the empty state when there are no conflicts", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/my-programs/conflicts": { conflicts: [] } });
    renderWithProviders(<ConflictsPage />);

    expect(await screen.findByText(/No attendance conflicts/)).toBeInTheDocument();
  });

  it("says a failed load failed, with a retry, instead of loading forever", async () => {
    setSession({ id: 1 });
    global.fetch = jest.fn(async () => ({ ok: false, status: 403, text: async () => JSON.stringify({ error: "Forbidden" }) }) as Response) as unknown as typeof fetch;
    renderWithProviders(<ConflictsPage />);

    expect(await screen.findByText("Couldn't load attendance conflicts")).toBeInTheDocument();
    expect(screen.queryByText(/Loading conflicts/)).not.toBeInTheDocument();
  });

  it("lists conflicting visits for a participant", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/my-programs/conflicts": { conflicts } });
    renderWithProviders(<ConflictsPage />);

    expect(await screen.findByText("Alice Kid")).toBeInTheDocument();
    expect(screen.getByText("Session 1")).toBeInTheDocument();
    expect(screen.getByText("#100")).toBeInTheDocument();
    expect(screen.getByText("#101")).toBeInTheDocument();
    expect(screen.getByText("open")).toBeInTheDocument();
    expect(screen.getByText("unassociated")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(2);
  });

  describe("deleting a duplicate visit", () => {
    /** Opens the page and confirms the delete of visit #101. */
    const deleteSecondVisit = async () => {
      setSession({ id: 1 });
      renderWithProviders(<ModalsProvider><ConflictsPage /></ModalsProvider>);
      await screen.findByText("#101");
      fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[1]);
      const dialog = await screen.findByRole("dialog", { name: "Delete duplicate visit?" });
      expect(dialog).toHaveTextContent("This removes visit #101.");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    };

    it("deletes the visit picked, says so, and takes the settled conflict off the list", async () => {
      let listed = conflicts;
      const fetchMock = mockFetchJson({
        "/api/my-programs/conflicts/resolve": () => { listed = []; return { success: true }; },
        "/api/my-programs/conflicts": () => ({ conflicts: listed }),
      });
      await deleteSecondVisit();

      expect(await screen.findByText(/No attendance conflicts/)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith("/api/my-programs/conflicts/resolve",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ visitId: 101 }) }));
      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Duplicate visit deleted." })));
    });

    it("shows why the server refused, and keeps the visit listed", async () => {
      const reads = mockFetchJson({ "/api/my-programs/conflicts": { conflicts } });
      const refusal = { error: "This visit is no longer in conflict." };
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "POST"
          ? { ok: false, status: 409, text: async () => JSON.stringify(refusal) } as Response
          : reads(input, init)) as unknown as typeof fetch;
      await deleteSecondVisit();

      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: refusal.error, color: "red" })));
      expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ message: "Duplicate visit deleted." }));
      expect(screen.getByText("#101")).toBeInTheDocument();
    });
  });
});
