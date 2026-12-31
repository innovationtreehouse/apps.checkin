// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));

import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { ModalsProvider } from "@mantine/modals";
import { renderWithProviders, mockFetchJson, setSession, setPathname, resetRtl, router, pressFromKeyboard } from "@/test-helpers/rtl";
import { notifications } from "@mantine/notifications";
import MyVisits from "../page";

beforeEach(() => {
  resetRtl();
  setPathname("/attendance/my-visits");
  (notifications.show as jest.Mock).mockClear();
});

const visits = [
  { id: 1, arrivedAt: "2026-01-01T14:00:00.000Z", departedAt: "2026-01-01T16:00:00.000Z", event: { name: "Open Gym" } },
  { id: 2, arrivedAt: "2026-01-02T14:00:00.000Z", departedAt: null, event: null },
];

/** Both the listing and the correction endpoints, so a PATCH/DELETE resolves 200. */
function mockRoutes() {
  return mockFetchJson({ "/api/profile/visits": { visits }, "/api/attendance/manual/": { flagged: false } });
}

describe("attendance/my-visits page", () => {
  it("renders the member's own visits", async () => {
    setSession({ id: 1 });
    mockRoutes();
    renderWithProviders(<MyVisits />);

    expect(await screen.findByText("Open Gym")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Edit visit" })).toHaveLength(1);
    expect(screen.getByText("Still checked in")).toBeInTheDocument();
    expect(router.push).not.toHaveBeenCalled();
  });

  // The gate is a plain sign-in check — no role: correcting your own record is
  // not an admin action.
  it("redirects a signed-out visitor", async () => {
    setSession(null);
    mockRoutes();
    renderWithProviders(<MyVisits />);

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/"));
  });

  it("saves an edited arrival through the self-correction route", async () => {
    setSession({ id: 1 });
    const fetchMock = mockRoutes();
    renderWithProviders(<MyVisits />);
    await screen.findByText("Open Gym");

    fireEvent.click(screen.getAllByRole("button", { name: "Edit visit" })[0]);
    fireEvent.change(screen.getByLabelText("Arrival time"), { target: { value: "2026-01-01T09:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/1", expect.objectContaining({ method: "PATCH" })),
    );
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Visit updated." })),
    );
  });

  it("shows why the server refused a save, and keeps the typed time", async () => {
    setSession({ id: 1 });
    const reads = mockRoutes();
    const refusal = { error: "This visit overlaps another one." };
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PATCH"
        ? { ok: false, status: 409, text: async () => JSON.stringify(refusal) } as Response
        : reads(input, init)) as unknown as typeof fetch;
    renderWithProviders(<MyVisits />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit visit" }));
    fireEvent.change(screen.getByLabelText("Arrival time"), { target: { value: "2026-01-01T09:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: refusal.error, color: "red" })),
    );
    expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ message: "Visit updated." }));
    expect(screen.getByLabelText("Arrival time")).toHaveValue("2026-01-01T09:30");
  });

  // A closed visit stays closed: the server ignores a cleared departure, so the
  // page must not offer a save that would toast success over a no-op.
  it("blocks saving a closed visit with the departure cleared", async () => {
    setSession({ id: 1 });
    const fetchMock = mockRoutes();
    renderWithProviders(<MyVisits />);
    await screen.findByText("Open Gym");

    fireEvent.click(screen.getAllByRole("button", { name: "Edit visit" })[0]); // the closed row
    fireEvent.change(screen.getByLabelText("Departure time"), { target: { value: "" } });

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/attendance/manual/1", expect.objectContaining({ method: "PATCH" }));
  });

  it("shows a bad time on its box and sends nothing", async () => {
    setSession({ id: 1 });
    const fetchMock = mockRoutes();
    renderWithProviders(<MyVisits />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit visit" }));

    fireEvent.change(screen.getByLabelText("Departure time"), { target: { value: "2025-12-31T09:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Departure time must be after arrival time")).toBeInTheDocument();
    expect(screen.getByLabelText("Departure time")).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(screen.getByLabelText("Arrival time"), { target: { value: "2999-01-01T09:00" } });
    expect(screen.queryByText("Departure time must be after arrival time")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Arrival time cannot be in the future.")).toBeInTheDocument();
    expect(screen.getByLabelText("Arrival time")).toHaveAttribute("aria-invalid", "true");
    expect(fetchMock).not.toHaveBeenCalledWith("/api/attendance/manual/1", expect.anything());
  });

  describe("an edit measured against a stored time with seconds", () => {
    const edit = async (stored: { arrivedAt: string; departedAt: string }) => {
      setSession({ id: 1 });
      const fetchMock = mockFetchJson({ "/api/profile/visits": { visits: [{ id: 1, event: null, ...stored }] }, "/api/attendance/manual/": {} });
      renderWithProviders(<MyVisits />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit visit" }));
      return fetchMock;
    };
    const saved = (body: object) => expect.objectContaining({ method: "PATCH", body: JSON.stringify(body) });

    it("saves an arrival moved to the departure's own minute", async () => {
      const departedAt = "2026-01-01T15:30:50.000Z";
      const fetchMock = await edit({ arrivedAt: "2026-01-01T15:00:10.000Z", departedAt });
      fireEvent.change(screen.getByLabelText("Arrival time"), { target: { value: "2026-01-01T09:30" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/1",
        saved({ arrivedAt: "2026-01-01T15:30:00.000Z", departedAt })));
    });

    it("lets the server answer for a visit under a minute long when neither box changed", async () => {
      const short = { arrivedAt: "2026-01-01T15:00:10.000Z", departedAt: "2026-01-01T15:00:50.000Z" };
      const fetchMock = await edit(short);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/1", saved(short)));
    });

    it("saves a visit under a minute long with a new departure", async () => {
      const arrivedAt = "2026-01-01T15:00:10.000Z";
      const fetchMock = await edit({ arrivedAt, departedAt: "2026-01-01T15:00:50.000Z" });
      fireEvent.change(screen.getByLabelText("Departure time"), { target: { value: "2026-01-01T09:45" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/1",
        saved({ arrivedAt, departedAt: "2026-01-01T15:45:00.000Z" })));
    });

    it("keeps an untouched time from the repeated hour when clocks go back", async () => {
      const arrivedAt = "2025-11-02T07:30:00.000Z"; // the second 1:30 AM in Chicago
      const fetchMock = await edit({ arrivedAt, departedAt: "2025-11-02T09:00:00.000Z" });
      fireEvent.change(screen.getByLabelText("Departure time"), { target: { value: "2025-11-02T04:00" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/1",
        saved({ arrivedAt, departedAt: "2025-11-02T10:00:00.000Z" })));
    });
  });

  it("deletes a visit after confirmation", async () => {
    setSession({ id: 1 });
    const fetchMock = mockRoutes();
    renderWithProviders(<ModalsProvider><MyVisits /></ModalsProvider>);
    await screen.findByText("Open Gym");

    fireEvent.click(screen.getAllByRole("button", { name: "Delete visit" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "Delete this visit?" });
    expect(dialog).toHaveTextContent(/your visit on 1\/1\/2026/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete visit" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/1", expect.objectContaining({ method: "DELETE" })),
    );
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Visit deleted." })),
    );
  });

  it("does not delete when the confirmation is cancelled, and returns focus to the button", async () => {
    setSession({ id: 1 });
    const fetchMock = mockRoutes();
    renderWithProviders(<ModalsProvider><MyVisits /></ModalsProvider>);
    await screen.findByText("Open Gym");

    const trigger = screen.getAllByRole("button", { name: "Delete visit" })[0];
    pressFromKeyboard(trigger);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());

    expect(fetchMock).not.toHaveBeenCalledWith("/api/attendance/manual/1", expect.objectContaining({ method: "DELETE" }));
  });

  it("shows the failure, not an empty list, when the load fails", async () => {
    setSession({ id: 1 });
    mockFetchJson({});
    renderWithProviders(<MyVisits />);

    expect(await screen.findByText("Couldn't load your visits")).toBeInTheDocument();
    expect(screen.queryByText("No visits in the last two weeks.")).not.toBeInTheDocument();
  });
});
