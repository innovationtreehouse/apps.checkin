// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock({ followUrl: true }));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));

import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { renderWithProviders, mockFetchJson as mockRoutes, setSearchParams, setSession, resetRtl, router } from "@/test-helpers/rtl";
import { notifications } from "@mantine/notifications";
import { OWN_HOUSEHOLD_VISIT_REFUSAL } from "@/lib/visitTimes";
import AdminVisitsPage from "../page";
import { personDayHref, visitHref } from "../visits";

// jsdom lacks scrollIntoView, which Mantine's Select calls on open.
beforeAll(() => { window.HTMLElement.prototype.scrollIntoView = jest.fn(); });

beforeEach(() => { resetRtl(); (notifications.show as jest.Mock).mockClear(); });

/** The page reads its total beside every list; `total` answers it. */
const mockFetchJson = (routes: Record<string, unknown>, total = 2) =>
  mockRoutes(Object.keys(routes).length ? { "/api/facility/visits/count": { total }, ...routes } : {});

const visits = [
  { id: 1, arrivedAt: "2026-01-01T14:00:00.000Z", departedAt: "2026-01-01T16:00:00.000Z", arrivedVia: "SCANNER", departedVia: "WEB", person: { name: "Val Volunteer" }, event: { name: "Open Gym" } },
  { id: 2, arrivedAt: "2026-01-02T14:00:00.000Z", departedAt: null, arrivedVia: "WEB", person: { name: "Stu Student" }, event: null },
];

describe("facility-ops/visits page", () => {
  it("says the list failed and keeps the controls", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({}); // every fetch 404s
    renderWithProviders(<AdminVisitsPage />);

    expect(await screen.findByText("Couldn't load the visits")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Closed out by a close" })).toBeInTheDocument();
  });

  /** Answers by the request's own query, so a filter and a page each get their rows. */
  const mockVisits = (answer: (query: URLSearchParams) => unknown, total: number | ((query: URLSearchParams) => number) = 2) => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = new URL(String(input), "http://localhost");
      const body = url.pathname.endsWith("/count")
        ? { total: typeof total === "number" ? total : total(url.searchParams) }
        : { visits: answer(url.searchParams) };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  };
  const listReads = (fetchMock: jest.Mock) =>
    fetchMock.mock.calls
      .filter(([url, init]) => String(url).startsWith("/api/facility/visits?") && !init?.method)
      .map(([url]) => new URL(String(url), "http://localhost").searchParams);

  it("the closed-out filter asks the server for it and names each close", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockVisits((query) => query.get("closedOut") === "true" ? [
      { ...visits[0], departedVia: "AUTO_CLOSE", facilityCloseId: 7, facilityClose: { closedBy: { name: "Kim Keyholder" } } },
      { ...visits[0], id: 3, departedVia: "FACILITY_CLOSE", facilityCloseId: 8, facilityClose: { closedBy: { name: "Kim Keyholder" } } },
      { ...visits[0], id: 4, departedVia: "FACILITY_CLOSE", facilityCloseId: 9, facilityClose: { closedBy: null } },
    ] : visits);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("switch", { name: "Closed out by a close" }));

    expect(await screen.findByText("#7 · Nightly")).toBeInTheDocument();
    expect(screen.getByText("#8 · Kim Keyholder")).toBeInTheDocument();
    expect(screen.getByText("#9 · Closer deleted")).toBeInTheDocument();
  });

  it("shows the total and page, and the next page asks the server for it", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockVisits((query) => query.get("page") === "3" ? [visits[1]] : [visits[0]], 134);
    renderWithProviders(<AdminVisitsPage />);
    expect(await screen.findByText("134 visits · Page 1 of 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "3" }));

    expect(await screen.findByText("Stu Student")).toBeInTheDocument();
    expect(screen.getByText("134 visits · Page 3 of 3")).toBeInTheDocument();
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining("page=3"), expect.anything());
    expect(listReads(fetchMock).at(-1)?.get("page")).toBe("3");
  });

  it("shows the last page for a page past the end", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("page=9");
    const fetchMock = mockVisits((query) => query.get("page") === "3" ? [visits[0]] : [], 134);
    renderWithProviders(<AdminVisitsPage />);

    expect(await screen.findByText("Val Volunteer")).toBeInTheDocument();
    expect(screen.getByText("134 visits · Page 3 of 3")).toBeInTheDocument();
    expect(listReads(fetchMock).at(-1)?.get("page")).toBe("3");
  });

  it("sends a date range to the list and the count, keeps it in the URL, and starts on page 1", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("page=3");
    const fetchMock = mockVisits(() => visits, 134);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-01-31" } });

    await waitFor(() => expect(Object.fromEntries(listReads(fetchMock).at(-1) ?? [])).toMatchObject({ page: "1", from: "2026-01-01", to: "2026-01-31" }));
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain("/api/facility/visits/count?from=2026-01-01&to=2026-01-31");
    expect(router.replace).toHaveBeenLastCalledWith(expect.stringContaining("from=2026-01-01&to=2026-01-31"), expect.anything());
  });

  it("opens on the one visit a link names, and Show all visits leaves it", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams(visitHref(1).split("?")[1]);
    const fetchMock = mockVisits((query) => query.get("visit") ? { Visit: [visits[0]], Person: [] } : visits, 1);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    expect(screen.getByText("Showing visit #1")).toBeInTheDocument();
    expect(Object.fromEntries(listReads(fetchMock)[0])).toEqual({ page: "1", visit: "1", removed: "true", sortBy: "arrivedAt", sortDir: "desc" });

    fireEvent.click(screen.getByRole("button", { name: "Show all visits" }));

    expect(await screen.findByText("Stu Student")).toBeInTheDocument();
    expect(Object.fromEntries(listReads(fetchMock).at(-1) ?? [])).toEqual({ page: "1", sortBy: "arrivedAt", sortDir: "desc" });
  });

  it("opens on one person's day from a link, naming the person only on the page", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams(personDayHref(7, "2026-01-01").split("?")[1]);
    const fetchMock = mockVisits(() => [visits[0]], 1);
    renderWithProviders(<AdminVisitsPage />);

    expect(await screen.findByText("Showing one person's visits: Val Volunteer")).toBeInTheDocument();
    expect(Object.fromEntries(listReads(fetchMock)[0])).toMatchObject({ person: "7", from: "2026-01-01", to: "2026-01-01" });
  });

  it("stays on the page and search after a removal", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("page=2");
    const fetchMock = mockVisits(() => visits, 134);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");
    fireEvent.change(screen.getByPlaceholderText(/Filter by/), { target: { value: "Val" } });
    await waitFor(() => expect(listReads(fetchMock).at(-1)?.get("q")).toBe("Val"));
    fireEvent.click(await screen.findByRole("button", { name: "2" }));
    await waitFor(() => expect(Object.fromEntries(listReads(fetchMock).at(-1) ?? [])).toMatchObject({ page: "2", q: "Val" }));
    router.push.mockClear();
    router.replace.mockClear();
    const before = listReads(fetchMock).length;

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Delete Visit Record" })).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(listReads(fetchMock).length).toBeGreaterThan(before));
    expect(Object.fromEntries(listReads(fetchMock).at(-1) ?? [])).toMatchObject({ page: "2", q: "Val" });
    expect(router.push).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("shows why the server refused a removal, and keeps the visit listed", async () => {
    setSession({ id: 1, isBoardMember: true });
    const reads = mockVisits(() => visits);
    const refusal = { error: "Use My Visits." };
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "DELETE"
        ? { ok: false, status: 403, json: async () => refusal, text: async () => JSON.stringify(refusal) } as Response
        : reads(input, init)) as unknown as typeof fetch;
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Delete Visit Record" })).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: refusal.error, color: "red" })));
    expect(screen.getByText("Val Volunteer")).toBeInTheDocument();
  });

  it("loads and renders visit rows", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);

    expect(await screen.findByText("Val Volunteer")).toBeInTheDocument();
    expect(screen.getByText("Stu Student")).toBeInTheDocument();
    expect(screen.getByText("Open Gym")).toBeInTheDocument();
    expect(screen.getByText("Open Facility")).toBeInTheDocument();
    expect(screen.getByText("Active")).toBeInTheDocument();
  });

  // The page must gate on the same roles the PATCH/DELETE /api/facility/visits
  // route allows (['isSysadmin', 'isBoardMember']) — UI and API agree on who
  // may edit/delete a visit.
  it("admits a board member (matches the API's edit/delete grant)", async () => {
    setSession({ id: 3, isBoardMember: true });
    mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);

    expect(await screen.findByText("Val Volunteer")).toBeInTheDocument();
    expect(router.push).not.toHaveBeenCalled();
  });

  // Operations reaches attendance in aggregate only — one person's visit
  // record is outside that reach, on the page as on the API.
  it("redirects an operations user", async () => {
    setSession({ id: 5, isOperations: true });
    mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/"));
  });

  it("redirects a non-privileged user (denied like the API)", async () => {
    setSession({ id: 4 });
    mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/"));
    expect(screen.queryByText("Val Volunteer")).not.toBeInTheDocument();
  });

  it("a sortable header sorts on the server and starts on page 1", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("page=2");
    const fetchMock = mockVisits((query) => query.get("sortBy") === "participant" ? [visits[1], visits[0]] : visits, 134);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: /Participant/ }));

    await waitFor(() => expect(screen.getAllByRole("row")[1]).toHaveTextContent("Stu Student"));
    expect(Object.fromEntries(listReads(fetchMock).at(-1) ?? [])).toEqual({ page: "1", sortBy: "participant", sortDir: "asc" });
  });

  it("searches on the server, from page 1, and keeps the typed text out of the URL", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("page=2");
    const fetchMock = mockVisits((query) => query.get("q") === "stu" ? [visits[1]] : visits, (query) => query.get("q") ? 1 : 134);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.change(screen.getByPlaceholderText(/Filter by/), { target: { value: "stu" } });

    await waitFor(() => expect(screen.queryByText("Val Volunteer")).not.toBeInTheDocument());
    expect(screen.getByText("Stu Student")).toBeInTheDocument();
    expect(await screen.findByText("1 visit · Page 1 of 1")).toBeInTheDocument();
    expect(Object.fromEntries(listReads(fetchMock).at(-1) ?? [])).toMatchObject({ page: "1", q: "stu" });
    expect(router.replace).toHaveBeenCalled();
    for (const [href] of router.replace.mock.calls) expect(href).not.toContain("stu");
  });

  it("edits and saves a visit's arrival/departure", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    // The open row offers no Edit or Delete, so the closed row (id 1) holds the only ones.
    // Both times are set, so the save passes the client pre-check and fires the PATCH.
    expect(screen.getByText(/^Still checked in/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const confirmModal = await screen.findByRole("dialog", { name: "Edit Past Visit Record" });
    fireEvent.click(within(confirmModal).getByRole("button", { name: "Continue" }));

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/facility/visits",
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Visit updated successfully." })));
  });

  it("the delete dialog says a removed visit can be restored, and confirming sends the DELETE", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Visit Record" });
    expect(dialog).toHaveTextContent(/can restore it from Visit History/);
    expect(dialog).not.toHaveTextContent(/permanently deleting/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/facility/visits",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ visitId: 1 }) }),
      ),
    );
  });

  it("flags a departure before arrival on the edited row's input and does not save", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const confirmModal = await screen.findByRole("dialog", { name: "Edit Past Visit Record" });
    fireEvent.click(within(confirmModal).getByRole("button", { name: "Continue" }));
    const departed = screen.getByLabelText("Departed");
    fireEvent.change(departed, { target: { value: "2000-01-01T00:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(departed).toHaveAttribute("aria-invalid", "true");
    expect(departed).toHaveFocus();
    expect(screen.getByText("Departure time must be after arrival time")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/facility/visits", expect.objectContaining({ method: "PATCH" }));
  });

  it("clears the edited row's departure error once the arrival it was checked against changes", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const confirmModal = await screen.findByRole("dialog", { name: "Edit Past Visit Record" });
    fireEvent.click(within(confirmModal).getByRole("button", { name: "Continue" }));
    const departed = screen.getByLabelText("Departed");
    fireEvent.change(departed, { target: { value: "2000-01-01T00:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(departed).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(screen.getByLabelText("Arrived"), { target: { value: "1999-12-31T23:00" } });

    expect(departed).not.toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByText("Departure time must be after arrival time")).not.toBeInTheDocument();
  });

  it("flags a cleared arrival on the edited row and does not save", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/facility/visits": { visits } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Edit Past Visit Record" })).getByRole("button", { name: "Continue" }));

    const arrived = screen.getByLabelText("Arrived");
    fireEvent.change(arrived, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(arrived).toHaveAttribute("aria-invalid", "true");
    expect(arrived).toHaveFocus();
    expect(screen.getByText("Arrival time is required")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/facility/visits", expect.objectContaining({ method: "PATCH" }));
  });

  it.each([
    ["unchanged, for the server to answer", null, "2026-01-01T15:00:10.000Z"],
    ["with a new arrival", "2026-01-01T08:30", "2026-01-01T14:30:00.000Z"],
  ])("saves a visit under a minute long %s", async (_case, typed, arrivedAt) => {
    setSession({ id: 1, isSysadmin: true });
    const short = { ...visits[0], arrivedAt: "2026-01-01T15:00:10.000Z", departedAt: "2026-01-01T15:00:50.000Z" };
    const fetchMock = mockFetchJson({ "/api/facility/visits": { visits: [short] } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Edit Past Visit Record" })).getByRole("button", { name: "Continue" }));

    if (typed) fireEvent.change(screen.getByLabelText("Arrived"), { target: { value: typed } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/facility/visits", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ visitId: 1, arrivedAt, departedAt: short.departedAt }),
    })));
  });

  it("adds a past visit for the chosen person at the typed times, says so, and closes", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/facility/visits": { visits },
      "/api/people/search": { people: [{ id: 7, name: "Pat Person", email: "pat@example.com" }, { id: 8, name: "Quinn Other", email: "quinn@example.com" }] },
    });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Add Visit" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Past Visit" });
    fireEvent.click(within(dialog).getByRole("textbox", { name: "Person" }));
    fireEvent.click(await screen.findByRole("option", { name: "Pat Person" }));
    fireEvent.change(within(dialog).getByLabelText("Arrived"), { target: { value: "2026-01-01T09:00" } });
    fireEvent.change(within(dialog).getByLabelText("Departed"), { target: { value: "2026-01-01T11:00" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Visit" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/facility/visits/insert", expect.objectContaining({
      method: "POST", body: JSON.stringify({ personId: 7, arrivedAt: "2026-01-01T15:00:00.000Z", departedAt: "2026-01-01T17:00:00.000Z" }),
    })));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Visit added." })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add Past Visit" })).not.toBeInTheDocument());
  });

  it("flags times in the future in Add Past Visit and does not post", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/facility/visits": { visits }, "/api/people/search": { people: [] } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Add Visit" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Past Visit" });
    fireEvent.change(within(dialog).getByLabelText("Arrived"), { target: { value: "2999-01-01T10:00" } });
    fireEvent.change(within(dialog).getByLabelText("Departed"), { target: { value: "2999-01-01T12:00" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Visit" }));

    expect(within(dialog).getByText("Arrival time cannot be in the future.")).toBeInTheDocument();
    expect(within(dialog).getByText("Departure time cannot be in the future.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/insert"))).toBe(false);
  });

  it("clears Add Past Visit's departure error once the arrival changes", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/facility/visits": { visits }, "/api/people/search": { people: [] } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Add Visit" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Past Visit" });
    fireEvent.change(within(dialog).getByLabelText("Arrived"), { target: { value: "2026-01-01T12:00" } });
    fireEvent.change(within(dialog).getByLabelText("Departed"), { target: { value: "2026-01-01T10:00" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Visit" }));
    expect(within(dialog).getByText("Departure time must be after arrival time")).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("Arrived"), { target: { value: "2026-01-01T09:00" } });

    expect(within(dialog).getByLabelText("Departed")).not.toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).queryByText("Departure time must be after arrival time")).not.toBeInTheDocument();
  });

  it("flags each missing field in Add Past Visit on its input and does not post", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/facility/visits": { visits }, "/api/people/search": { people: [] } });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("button", { name: "Add Visit" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Past Visit" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Visit" }));

    const person = within(dialog).getByRole("textbox", { name: "Person" });
    expect(person).toHaveAttribute("aria-invalid", "true");
    expect(person).toHaveFocus();
    expect(within(dialog).getByLabelText("Arrived")).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByLabelText("Departed")).toHaveAttribute("aria-invalid", "true");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/insert"))).toBe(false);
    expect(notifications.show).not.toHaveBeenCalled();
  });

  it.each([
    ["the viewer's own visit", { personId: 1, person: { name: "Val Volunteer", householdId: 10 } }, true],
    ["a household member's visit", { personId: 2, person: { name: "Val Volunteer", householdId: 10 } }, true],
    ["another household's visit", { personId: 3, person: { name: "Val Volunteer", householdId: 20 } }, false],
  ])("on %s, turns the buttons off with the reason only for the viewer's household", async (_case, whose, off) => {
    setSession({ id: 1, isBoardMember: true, householdId: 10 });
    setSearchParams("removed=1");
    const removed = { ...visits[0], ...whose, id: 9, event: { name: "Removed Gym" }, deletedAt: "2026-01-03T10:00:00.000Z", deletedById: 4 };
    mockVisits(() => ({ Visit: [{ ...visits[0], ...whose }, removed], Person: [] }));
    renderWithProviders(<AdminVisitsPage />);

    const liveRow = (await screen.findByText("Open Gym")).closest("tr") as HTMLElement;
    const removedRow = screen.getByText("Removed Gym").closest("tr") as HTMLElement;
    for (const [row, name] of [[liveRow, "Edit"], [liveRow, "Delete"], [removedRow, "Restore"]] as const) {
      expect(within(row).getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(off);
    }
    for (const row of [liveRow, removedRow]) {
      expect(within(row).queryAllByText(OWN_HOUSEHOLD_VISIT_REFUSAL)).toHaveLength(off ? 1 : 0);
    }
  });

  it("Add Past Visit refuses someone in the viewer's household on the Person box, until someone else is picked", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 10 });
    mockFetchJson({
      "/api/facility/visits": { visits },
      "/api/people/search": { people: [
        { id: 7, name: "Pat Person", email: "pat@example.com", household: { id: 10 } },
        { id: 8, name: "Quinn Other", email: "quinn@example.com", household: { id: 20 } },
      ] },
    });
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");
    fireEvent.click(screen.getByRole("button", { name: "Add Visit" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Past Visit" });
    const person = within(dialog).getByRole("textbox", { name: "Person" });
    const add = within(dialog).getByRole("button", { name: "Add Visit" });

    fireEvent.click(person);
    fireEvent.click(await screen.findByRole("option", { name: "Pat Person" }));
    expect(within(dialog).getByText(OWN_HOUSEHOLD_VISIT_REFUSAL)).toBeInTheDocument();
    expect(person).toHaveAttribute("aria-invalid", "true");
    expect(add).toBeDisabled();

    fireEvent.change(person, { target: { value: "Quinn" } });
    fireEvent.click(await screen.findByRole("option", { name: "Quinn Other" }));
    expect(within(dialog).queryByText(OWN_HOUSEHOLD_VISIT_REFUSAL)).not.toBeInTheDocument();
    expect(add).toBeEnabled();
  });

  it("show removed lists removed visits beside live ones, naming who removed each", async () => {
    setSession({ id: 1, isSysadmin: true });
    const removed = { ...visits[0], id: 9, person: { name: "Rae Removed" }, deletedAt: "2026-01-03T10:00:00.000Z", deletedById: 4 };
    const fetchMock = mockVisits((query) =>
      query.get("removed") === "true" ? { Visit: [removed, ...visits], Person: [{ id: 4, name: "Bo Board" }] } : visits);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");
    expect(screen.queryByText("Rae Removed")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Show removed" }));

    const row = (await screen.findByText("Rae Removed")).closest("tr") as HTMLElement;
    expect(screen.getByText("Val Volunteer")).toBeInTheDocument();
    expect(row).toHaveTextContent(/Bo Board · /);
    expect(within(row).queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();

    const before = listReads(fetchMock).length;
    fireEvent.click(within(row).getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/facility/visits/restore",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ visitId: 9 }) }),
      ),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Visit restored." })));
    // The write re-reads the same view, so the restored visit shows as live.
    await waitFor(() => expect(listReads(fetchMock).length).toBeGreaterThan(before));
    expect(listReads(fetchMock).at(-1)?.get("removed")).toBe("true");
  });

  it("turning show removed off drops a sort on its column", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("removed=1&sortBy=deletedAt&sortDir=asc");
    const fetchMock = mockVisits((query) => query.get("removed") === "true" ? { Visit: visits, Person: [] } : visits);
    renderWithProviders(<AdminVisitsPage />);
    await screen.findByText("Val Volunteer");

    fireEvent.click(screen.getByRole("switch", { name: "Show removed" }));

    await waitFor(() => expect(Object.fromEntries(listReads(fetchMock).at(-1) ?? [])).toEqual({ page: "1", sortBy: "arrivedAt", sortDir: "desc" }));
  });

  it("the closed-out view lists no removed visits while show removed is on, and keeps the server's close order", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("removed=1");
    const closedVisit = (id: number, name: string, facilityCloseId: number) =>
      ({ ...visits[0], id, person: { name }, departedVia: "FACILITY_CLOSE", facilityCloseId, facilityClose: { closedBy: { name: "Kim Keyholder" } } });
    mockVisits((query) => query.get("closedOut") === "true"
      ? [closedVisit(5, "Cal Close9", 9), closedVisit(6, "Cy Close8", 8)]
      : { Visit: [{ ...visits[0], id: 7, person: { name: "Rae Removed" }, deletedAt: "2026-01-03T10:00:00.000Z", deletedById: 4 }], Person: [{ id: 4, name: "Bo Board" }] });
    renderWithProviders(<AdminVisitsPage />);
    expect(await screen.findByText("Rae Removed")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Closed out by a close" }));

    await screen.findByText("Cal Close9");
    expect(screen.queryByText("Rae Removed")).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Removed" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Show removed" })).toBeDisabled();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual(["5", "6"]);

    fireEvent.click(screen.getByRole("switch", { name: "Closed out by a close" }));

    expect(await screen.findByText("Rae Removed")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Removed" })).toBeInTheDocument();
  });
});
