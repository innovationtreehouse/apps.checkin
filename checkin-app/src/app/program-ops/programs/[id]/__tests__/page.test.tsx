// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
jest.mock("@mantine/modals", () => ({ ...jest.requireActual("@mantine/modals"), modals: { openConfirmModal: jest.fn() } }));

import { act, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { modals } from "@mantine/modals";
import { jsonBody } from "@/test-helpers/jsonBody";
import { renderWithProviders, mockFetchJson, setSession, resetRtl, router } from "@/test-helpers/rtl";
import { YEAR_FROM_THE_BOARD } from "@/lib/programs/rules/programEdit";
import { SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL } from "@/lib/programs/rules/handEnrollment";
import { PRICE_INVALID } from "@/lib/programs/rules/programPrice";
import { NO_FUTURE_DEADLINE, REMINDERS_FIRST, RESERVATIONS_OFF } from "@/lib/programs/reservationRules";
import ProgramDetailsPage from "../page";

// `mockFetchJson` always answers a matched URL with 200; several branches below
// need a specific HTTP method and/or a non-2xx status (404/500/network error) on
// the SAME url other requests hit successfully, which its url-only routing can't
// express. This routes by url substring + method, letting `result` vary per rule
// (or be a function for a stateful sequence of responses).
type RouteResult = { ok?: boolean; status?: number; body?: unknown; throws?: boolean };
function routedFetch(rules: { url: string; method?: string; result: RouteResult | (() => RouteResult) }[]) {
  const fn = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method || "GET").toUpperCase();
    const rule = rules.find((r) => url.includes(r.url) && (!r.method || r.method === method));
    const res = rule ? (typeof rule.result === "function" ? rule.result() : rule.result) : { ok: false, status: 404, body: {} };
    if (res.throws) throw new Error("network error");
    const body = res.body ?? {};
    return {
      ok: res.ok !== false,
      status: res.status ?? (res.ok !== false ? 200 : 500),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response;
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

// React's `use()` suspends on a bare Promise until its microtask settles, which
// needs an async act() the RTL render() doesn't provide. Pre-tagging the promise
// as already-fulfilled (the same fields React's `use()` checks) makes `use()`
// return the value synchronously, so a plain render() works.
function resolvedParams(value: { id: string }): Promise<{ id: string }> {
  const p = Promise.resolve(value) as Promise<{ id: string }> & { status?: string; value?: unknown };
  p.status = "fulfilled";
  p.value = value;
  return p;
}

beforeEach(() => resetRtl());

const programData = {
  id: 1,
  name: "Robotics Club",
  startAt: "2026-01-10T00:00:00.000Z",
  endAt: "2026-05-10T00:00:00.000Z",
  leadMentorId: 5,
  phase: "RUNNING",
  enrollmentStatus: "OPEN",
  minAge: 10,
  maxAge: 18,
  maxParticipants: 20,
  orgMemberOnly: false,
  previousRunId: null,
  previousRun: null,
  nextRun: null,
  ongoing: false,
  reservationsEnabled: false,
  confirmationDeadline: null,
  confirmationReminderDays: [],
  remindersSaved: false,
  participants: [
    {
      personId: 101, status: "ACTIVE", pendingSince: null,
      person: { name: "Alice Kid", email: "alice@example.com", phone: "5125551234" },
    },
    {
      personId: 102, status: "PENDING", pendingSince: "2026-01-06T00:00:00.000Z",
      person: { name: "Charlie Kid", email: "charlie@example.com" },
    },
  ],
  volunteers: [
    { personId: 201, isCore: true, person: { name: "Vera Volunteer", email: "vera@example.com" } },
  ],
  events: [
    { id: 301, name: "Session 1", startAt: "2026-02-01T18:00:00.000Z", endAt: "2026-02-01T20:00:00.000Z", attendanceConfirmedAt: null },
  ],
  leadMentor: { name: "Mandy Mentor", email: "mandy@example.com" },
  orgMemberPriceCents: null,
  nonOrgMemberPriceCents: null,
  shopifyProductId: null,
};

// A participant's Remove sits in their row menu.
async function openRemove(name: string) {
  fireEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
}

function renderPage() {
  return renderWithProviders(<ProgramDetailsPage params={resolvedParams({ id: "1" })} />);
}

describe("ProgramDetailsPage", () => {
  it("loads and renders the general tab for an authorized admin", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": programData });
    renderPage();

    expect(await screen.findByRole("heading", { name: "Robotics Club", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Running", { selector: ".mantine-Badge-label" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Running", hidden: true })).toBeInTheDocument();
    expect(screen.getByText("2 / 20")).toBeInTheDocument();
    expect(screen.getByText("Mandy Mentor (mandy@example.com)")).toBeInTheDocument();
  });

  it("renders a zero max participants as a real cap, not as uncapped", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": { ...programData, maxParticipants: 0 } });
    renderPage();

    expect(await screen.findByText("2 / 0")).toBeInTheDocument();
  });

  it("switches to the roster tab and shows volunteers/participants", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": programData });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    expect(await screen.findByText(/Vera Volunteer/)).toBeInTheDocument();
    expect(screen.getByText(/Alice Kid/)).toBeInTheDocument();
    expect(screen.getByText(/Charlie Kid/)).toBeInTheDocument();
  });

  it("shows each participant's age, or that it is unknown", async () => {
    setSession({ id: 1, isSysadmin: true });
    const withAges = {
      ...programData,
      participants: [
        { ...programData.participants[0], age: 12 },
        { ...programData.participants[1], age: null },
      ],
    };
    mockFetchJson({ "/api/programs/1": withAges });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    expect(await screen.findByText("(12)")).toBeInTheDocument();
    expect(screen.getByText("(age unknown)")).toBeInTheDocument();
  });

  it("searches and adds a volunteer", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/programs/1/eligible-participants": { members: [{ id: 555, name: "Wendy West", ageWarning: null }] },
      "/api/programs/1/volunteers": {},
      "/api/programs/1": programData,
    });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    const volunteerSearch = (await screen.findAllByPlaceholderText("Start typing to search..."))[0];
    fireEvent.change(volunteerSearch, { target: { value: "Wendy" } });

    expect(await screen.findByText("Wendy West")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Wendy West"));

    const addButtons = screen.getAllByRole("button", { name: "Add" });
    fireEvent.click(addButtons[0]);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/volunteers",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ personId: 555 }) }),
      ),
    );
  });

  it("shows scheduled events on the events tab", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": programData });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    expect(await screen.findByText("Session 1")).toBeInTheDocument();
    // Event ended in the past with no attendanceConfirmedAt -> needs confirmation.
    expect(screen.getByRole("link", { name: "Confirm Attendance" })).toBeInTheDocument();
  });

  it("shows a not-found message and navigates back", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({}); // no route matches -> 404
    renderPage();

    expect(await screen.findByText("Program not found.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(router.push).toHaveBeenCalledWith("/program-ops/programs");
  });

  it("shows a load error with a retry on a non-404 load failure", async () => {
    setSession({ id: 1, isSysadmin: true });
    let failed = true;
    routedFetch([{ url: "/api/programs/1", method: "GET", result: () => (failed ? { ok: false, status: 403, body: { error: "Forbidden" } } : { ok: true, body: programData }) }]);
    renderPage();

    expect(await screen.findByText("Couldn't load the program")).toBeInTheDocument();
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Robotics Club", level: 1 })).toBeInTheDocument();
  });

  it("shows a forbidden message for a user without authorization", async () => {
    setSession({ id: 42, isSysadmin: false, isBoardMember: false });
    mockFetchJson({ "/api/programs/1": programData }); // leadMentorId is 5, not 42
    renderPage();

    expect(await screen.findByText("Forbidden: Not authorized to manage this program.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(router.push).toHaveBeenCalledWith("/programs");
  });

  it("edits general-tab fields and saves settings successfully", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = routedFetch([
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
      { url: "/api/programs/1", method: "PATCH", result: { ok: true, body: {} } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.change(screen.getByLabelText("Start Date"), { target: { value: "2026-02-01" } });
    fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2026-06-01" } });
    fireEvent.change(screen.getByLabelText("Minimum Age (Optional)"), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("Maximum Age (Optional)"), { target: { value: "16" } });
    fireEvent.change(screen.getByLabelText("Max Participants (Optional)"), { target: { value: "30" } });
    fireEvent.click(screen.getByLabelText("Treehouse Members-Only Program"));

    fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/programs/1", expect.objectContaining({ method: "PATCH" })),
    );
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Saved." })),
    );
  });

  it("shows a save's price-sync warning and sale-reopened notice until dismissed, instead of plain Saved", async () => {
    setSession({ id: 1, isSysadmin: true });
    const warning = "Program saved, but the Shopify price is out of date — the sysadmin list has been emailed. Set the price by hand in Shopify on both the public and reserved-seat products.";
    const notice = "Sale reopened. The public store product stays hidden: re-list it in Shopify by hand if it should sell again.";
    jest.mocked(notifications.show).mockClear();
    routedFetch([
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
      { url: "/api/programs/1", method: "PATCH", result: { ok: true, body: { success: true, warning, notice } } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "yellow", message: warning, autoClose: false })),
    );
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "yellow", message: notice, autoClose: false }));
    expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ message: "Saved." }));
  });

  it("shows the server error message when saving general settings fails", async () => {
    setSession({ id: 1, isSysadmin: true });
    routedFetch([
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
      { url: "/api/programs/1", method: "PATCH", result: { ok: false, status: 400, body: { error: "Invalid dates." } } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Invalid dates.", autoClose: false })),
    );
  });

  it("shows a network error message when saving general settings throws", async () => {
    setSession({ id: 1, isSysadmin: true });
    routedFetch([
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
      { url: "/api/programs/1", method: "PATCH", result: { throws: true } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false }),
      ),
    );
  });

  it("switches to editing the program leader, selects a new one, then cancels back", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({
      "/api/programs/1/eligible-participants": {},
      "/api/people/search": { people: [{ id: 9, name: "Andy Adult", email: "andy@example.com" }] },
      "/api/programs/1": programData,
    });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    expect(screen.getByText("Mandy Mentor (mandy@example.com)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByRole("button", { name: "Save Settings" })).toBeDisabled();

    const mentorSearchInput = screen.getByPlaceholderText("Search adults...");
    fireEvent.change(mentorSearchInput, { target: { value: "Andy" } });
    fireEvent.click(await screen.findByText("Andy Adult"));
    expect(screen.getByRole("button", { name: "Save Settings" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Mandy Mentor (mandy@example.com)")).toBeInTheDocument();
  });

  it("shows read-only mentor text and the no-mentor state for a non-admin lead", async () => {
    const soloProgram = { ...programData, leadMentorId: 8, leadMentor: null };
    setSession({ id: 8, isSysadmin: false, isBoardMember: false });
    mockFetchJson({ "/api/programs/1": soloProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    expect(screen.getByText("No Program Leader Assigned")).toBeInTheDocument();
    expect(screen.getByText("*Only the Board can change the Program Leader.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    expect(await screen.findByText(/Only the Board or Finance enroll participants here/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enroll" })).not.toBeInTheDocument();
  });

  it("shows disabled price inputs and warns when no max participants is set for a priced program", async () => {
    const paidProgram = { ...programData, orgMemberPriceCents: 1500, nonOrgMemberPriceCents: 750, maxParticipants: null };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": paidProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    expect(screen.getByLabelText("Treehouse Member Price ($)")).toBeDisabled();
    expect(screen.getByLabelText("Treehouse Member Price ($)")).toHaveValue("15");
    expect(screen.getByLabelText("Full Price ($)")).toHaveValue("7.5");
    expect(screen.getByText(/No max participants set/)).toBeInTheDocument();
  });

  it("toggles a volunteer's core status", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs/1/volunteers": {}, "/api/programs/1": programData });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    const coreCheckbox = await screen.findByLabelText("Core Volunteer");
    fireEvent.click(coreCheckbox);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/volunteers",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ personId: 201, isCore: false }) }),
      ),
    );
  });

  it("removes a volunteer only when the confirm dialog is accepted", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs/1/volunteers": {}, "/api/programs/1": programData });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Vera Volunteer/);

    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);
    const declineModal = await screen.findByRole("dialog", { name: "Remove Volunteer" });
    fireEvent.click(within(declineModal).getByRole("button", { name: "Cancel" }));
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/programs/1/volunteers",
      expect.objectContaining({ method: "DELETE" }),
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);
    const confirmModal = await screen.findByRole("dialog", { name: "Remove Volunteer" });
    fireEvent.click(within(confirmModal).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/volunteers",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ personId: 201 }) }),
      ),
    );
  });

  describe("a volunteer whose background check isn't current", () => {
    const warning = { error: "This person isn't current on their background check.", code: "CHECK_ACKNOWLEDGEMENT_REQUIRED" };
    // Answers the warning until the request carries the acknowledgement.
    const warnUntilAcknowledged = (method: string) => ({
      url: "/api/programs/1/volunteers",
      method,
      result: () => {
        const calls = (global.fetch as jest.Mock).mock.calls.filter(([u, i]) => String(u).includes("/volunteers") && (i as RequestInit | undefined)?.method === method);
        const body = JSON.parse((calls[calls.length - 1][1] as RequestInit).body as string);
        return body.acknowledgeCheck ? { ok: true, body: {} } : { ok: false, status: 409, body: warning };
      },
    });
    const bodiesSent = (fetchMock: jest.Mock, method: string) => fetchMock.mock.calls
      .filter(([u, i]) => String(u).includes("/volunteers") && (i as RequestInit | undefined)?.method === method)
      .map(([, i]) => JSON.parse((i as RequestInit).body as string));

    beforeEach(() => { jest.mocked(modals.openConfirmModal).mockClear(); jest.mocked(notifications.show).mockClear(); });

    it("warns on add, and adds with the acknowledgement on Got it", async () => {
      setSession({ id: 1, isSysadmin: true });
      const fetchMock = routedFetch([
        { url: "/api/programs/1/eligible-participants", method: "GET", result: { ok: true, body: { members: [{ id: 555, name: "Wendy West", ageWarning: null }] } } },
        warnUntilAcknowledged("POST"),
        { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
      ]);
      renderPage();
      await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
      fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
      fireEvent.change((await screen.findAllByPlaceholderText("Start typing to search..."))[0], { target: { value: "Wendy" } });
      fireEvent.click(await screen.findByText("Wendy West"));
      fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);

      await waitFor(() => expect(modals.openConfirmModal).toHaveBeenCalledTimes(1));
      const ack = jest.mocked(modals.openConfirmModal).mock.calls[0][0];
      expect(ack.title).toBe("Wendy West isn't current on their background check");
      expect(ack.labels).toEqual({ confirm: "Got it", cancel: "Cancel" });
      expect(notifications.show).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue("Wendy West")).toBeInTheDocument();

      await act(async () => { await ack.onConfirm?.(); });

      expect(bodiesSent(fetchMock, "POST")).toEqual([{ personId: 555 }, { personId: 555, acknowledgeCheck: true }]);
      expect(screen.queryByDisplayValue("Wendy West")).not.toBeInTheDocument();
      expect(notifications.show).not.toHaveBeenCalled();
    });

    it("warns on making core, and saves with the acknowledgement on Got it", async () => {
      setSession({ id: 1, isSysadmin: true });
      const plain = { ...programData, volunteers: [{ ...programData.volunteers[0], isCore: false }] };
      const fetchMock = routedFetch([
        warnUntilAcknowledged("PATCH"),
        { url: "/api/programs/1", method: "GET", result: { ok: true, body: plain } },
      ]);
      renderPage();
      await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
      fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
      fireEvent.click(await screen.findByLabelText("Core Volunteer"));

      await waitFor(() => expect(modals.openConfirmModal).toHaveBeenCalledTimes(1));
      const ack = jest.mocked(modals.openConfirmModal).mock.calls[0][0];
      expect(ack.title).toBe("Vera Volunteer isn't current on their background check");

      await act(async () => { await ack.onConfirm?.(); });

      expect(bodiesSent(fetchMock, "PATCH")).toEqual([{ personId: 201, isCore: true }, { personId: 201, isCore: true, acknowledgeCheck: true }]);
      expect(notifications.show).not.toHaveBeenCalled();
    });
  });

  it("keeps the volunteer selection when the add request fails", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = routedFetch([
      { url: "/api/programs/1/eligible-participants", method: "GET", result: { ok: true, body: { members: [{ id: 555, name: "Wendy West", ageWarning: null }] } } },
      { url: "/api/programs/1/volunteers", method: "POST", result: { ok: false, status: 400, body: {} } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    const volunteerSearch = (await screen.findAllByPlaceholderText("Start typing to search..."))[0];
    fireEvent.change(volunteerSearch, { target: { value: "Wendy" } });
    fireEvent.click(await screen.findByText("Wendy West"));
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/programs/1/volunteers", expect.objectContaining({ method: "POST" })),
    );
    expect(screen.getByDisplayValue("Wendy West")).toBeInTheDocument();
  });

  it("shows empty states when there are no volunteers, participants, or events", async () => {
    const emptyProgram = { ...programData, participants: [], volunteers: [], events: [] };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": emptyProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    expect(await screen.findByText("No volunteers assigned.")).toBeInTheDocument();
    expect(screen.getByText("No active participants yet.")).toBeInTheDocument();
    expect(screen.getByText("No pending participants.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    expect(await screen.findByText("No events scheduled.")).toBeInTheDocument();
  });

  it("enrolls a picked participant once the Board says what it stands for, and shows a server error otherwise", async () => {
    setSession({ id: 1, isBoardMember: true });
    const eligible = {
      members: [
        { id: 777, name: "Gerry Grownup", ageWarning: null },
        { id: 778, name: "Kiki Kid", ageWarning: "Too young" },
      ],
    };
    let attempt = 0;
    const fetchMock = routedFetch([
      { url: "/api/programs/1/eligible-participants", method: "GET", result: { ok: true, body: eligible } },
      {
        url: "/api/programs/1/participants", method: "POST",
        result: () => (attempt++ === 0 ? { ok: false, status: 400, body: { error: "Program is full." } } : { ok: true, body: {} }),
      },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: pricedProgram } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    const participantSearch = (await screen.findAllByPlaceholderText("Start typing to search..."))[1];
    fireEvent.change(participantSearch, { target: { value: "e" } });
    await screen.findByText("Kiki Kid");
    expect(screen.getAllByText(/Too young/)).toHaveLength(1);
    fireEvent.click(screen.getByText("Gerry Grownup"));

    fireEvent.click(screen.getByRole("button", { name: "Enroll" }));
    const declineModal = await screen.findByRole("dialog", { name: "Enroll Gerry Grownup" });
    fireEvent.click(within(declineModal).getByRole("button", { name: "Cancel" }));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/programs/1/participants", expect.anything());

    // The picker's button comes first; a closed dialog may linger in the DOM.
    fireEvent.click(screen.getAllByRole("button", { name: "Enroll" })[0]);
    const modal = await screen.findByRole("dialog", { name: "Enroll Gerry Grownup" });
    expect(within(modal).getByRole("button", { name: "Enroll" })).toBeDisabled();
    expect(within(modal).queryByText("This bypasses all payment.")).not.toBeInTheDocument();
    fireEvent.click(within(modal).getByLabelText("No payment (comp)"));
    expect(within(modal).getByText("This bypasses all payment.")).toBeInTheDocument();
    fireEvent.click(within(modal).getByRole("button", { name: "Enroll" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Program is full.", autoClose: false })),
    );

    fireEvent.click(within(modal).getByRole("button", { name: "Enroll" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ personId: 777, basis: "COMP" }) }),
      ),
    );
  });

  describe("limits the Board is asked about", () => {
    const FULL = { code: "FULL", message: "Program has reached maximum capacity." };
    const TOO_YOUNG = { code: "TOO_YOUNG", message: "Participant must be at least 16 years old." };
    const ask = (...limits: { code: string; message: string }[]): RouteResult =>
      ({ ok: false, status: 400, body: { error: limits[0].message, requiresOverride: true, limits } });
    const question = () => screen.findByRole("dialog", { name: "Add Gerry Grownup anyway?" });
    const sent = (fetchMock: jest.Mock) => fetchMock.mock.calls
      .filter(([, i]) => (i as RequestInit | undefined)?.method === "POST")
      .map(([, i]) => JSON.parse((i as RequestInit).body as string));

    // Picks Gerry on the roster and presses Enroll; the enroll route answers `answers` in turn.
    async function pickAndEnroll(program: object, answers: RouteResult[]) {
      jest.mocked(notifications.show).mockClear();
      const queue = [...answers];
      const fetchMock = routedFetch([
        { url: "/api/programs/1/eligible-participants", method: "GET", result: { ok: true, body: { members: [{ id: 777, name: "Gerry Grownup", ageWarning: null }] } } },
        { url: "/api/programs/1/participants", method: "POST", result: () => queue.shift() ?? { ok: true, body: {} } },
        { url: "/api/programs/1", method: "GET", result: { ok: true, body: program } },
      ]);
      renderPage();
      await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
      fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
      fireEvent.change((await screen.findAllByPlaceholderText("Start typing to search..."))[1], { target: { value: "G" } });
      fireEvent.click(await screen.findByText("Gerry Grownup"));
      fireEvent.click(screen.getByRole("button", { name: "Enroll" }));
      return fetchMock;
    }

    it("names every limit on a free program, and adds the person on a yes", async () => {
      setSession({ id: 1, isSysadmin: true });
      const fetchMock = await pickAndEnroll(programData, [ask(TOO_YOUNG, FULL)]);
      const dialog = await question();
      expect(within(dialog).getByText(TOO_YOUNG.message)).toBeInTheDocument();
      expect(within(dialog).getByText(FULL.message)).toBeInTheDocument();
      expect(notifications.show).not.toHaveBeenCalled();

      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Add anyway" })).toBeEnabled());
      fireEvent.click(within(dialog).getByRole("button", { name: "Add anyway" }));
      await waitFor(() => expect(sent(fetchMock)).toEqual([
        { personId: 777 },
        { personId: 777, override: true, acknowledgedLimits: ["TOO_YOUNG", "FULL"] },
      ]));
      await waitFor(() => expect(screen.queryByDisplayValue("Gerry Grownup")).not.toBeInTheDocument());
    });

    it("adds nobody on a cancel, and keeps the pick", async () => {
      setSession({ id: 1, isBoardMember: true });
      const fetchMock = await pickAndEnroll(programData, [ask(FULL)]);
      const dialog = await question();
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeEnabled());
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: /anyway/ })).not.toBeInTheDocument());
      expect(sent(fetchMock)).toEqual([{ personId: 777 }]);
      expect(screen.getByDisplayValue("Gerry Grownup")).toBeInTheDocument();
    });

    it("asks again about a limit that appears after the first yes", async () => {
      setSession({ id: 1, isBoardMember: true });
      const fetchMock = await pickAndEnroll(programData, [ask(TOO_YOUNG), ask(TOO_YOUNG, FULL)]);
      await question();
      await waitFor(() => expect(screen.getByRole("button", { name: "Add anyway" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Add anyway" }));
      await screen.findByText(FULL.message);
      await waitFor(() => expect(screen.getByRole("button", { name: "Add anyway" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Add anyway" }));
      await waitFor(() => expect(sent(fetchMock).map((b) => b.acknowledgedLimits)).toEqual([undefined, ["TOO_YOUNG"], ["TOO_YOUNG", "FULL"]]));
    });

    it("keeps a priced program's payment basis, order number and note through a cancel and a yes", async () => {
      setSession({ id: 1, isBoardMember: true });
      const fetchMock = await pickAndEnroll(pricedProgram, [ask(FULL), ask(FULL)]);
      const form = await screen.findByRole("dialog", { name: "Enroll Gerry Grownup" });
      fireEvent.click(within(form).getByLabelText("Store order matched by hand"));
      fireEvent.change(within(form).getByLabelText(/Store order id/), { target: { value: "1234" } });
      fireEvent.change(within(form).getByLabelText(/Note/), { target: { value: "matched by phone" } });
      fireEvent.click(within(form).getByRole("button", { name: "Enroll" }));
      const asked = await question();
      await waitFor(() => expect(within(asked).getByRole("button", { name: "Cancel" })).toBeEnabled());
      fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: /anyway/ })).not.toBeInTheDocument());
      const back = await screen.findByRole("dialog", { name: "Enroll Gerry Grownup" });
      expect(within(back).getByLabelText(/Store order id/)).toHaveValue("1234");
      expect(within(back).getByLabelText(/Note/)).toHaveValue("matched by phone");
      fireEvent.click(within(back).getByRole("button", { name: "Enroll" }));
      const again = await question();
      await waitFor(() => expect(within(again).getByRole("button", { name: "Add anyway" })).toBeEnabled());
      fireEvent.click(within(again).getByRole("button", { name: "Add anyway" }));

      const typed = { personId: 777, basis: "MATCHED_ORDER", shopifyOrderId: "1234", note: "matched by phone" };
      await waitFor(() => expect(sent(fetchMock)).toEqual([typed, typed, { ...typed, override: true, acknowledgedLimits: ["FULL"] }]));
    });

    it("shows a refusal that names no limits to confirm, and asks nothing", async () => {
      setSession({ id: 1, isBoardMember: true });
      await pickAndEnroll(programData, [{ ok: false, status: 400, body: { error: FULL.message, requiresOverride: true } }]);
      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: FULL.message })));
      expect(screen.queryByRole("dialog", { name: /anyway/ })).not.toBeInTheDocument();
    });
  });

  it("says so when an enrolment never reaches the server, and keeps the pick", async () => {
    setSession({ id: 1, isBoardMember: true });
    routedFetch([
      { url: "/api/programs/1/eligible-participants", method: "GET", result: { ok: true, body: { members: [{ id: 777, name: "Gerry Grownup", ageWarning: null }] } } },
      { url: "/api/programs/1/participants", method: "POST", result: { throws: true } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: pricedProgram } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    fireEvent.change((await screen.findAllByPlaceholderText("Start typing to search..."))[1], { target: { value: "G" } });
    fireEvent.click(await screen.findByText("Gerry Grownup"));
    fireEvent.click(screen.getByRole("button", { name: "Enroll" }));
    const modal = await screen.findByRole("dialog", { name: "Enroll Gerry Grownup" });
    fireEvent.click(within(modal).getByLabelText("Paid outside the store"));
    fireEvent.click(within(modal).getByRole("button", { name: "Enroll" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false }),
      ),
    );
    expect(screen.getByDisplayValue("Gerry Grownup")).toBeInTheDocument();
  });

  it("gives a sysadmin no Enroll button on a priced program", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": pricedProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    expect(await screen.findByText(/Only the Board or Finance enroll participants here/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enroll" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Charlie Kid" }));
    expect(screen.queryByRole("menuitem", { name: "Enroll" })).not.toBeInTheDocument();
  });

  it("shows Finance only the roster, and enrolls an unpaid place paid by check from its row menu", async () => {
    setSession({ id: 9, isFinance: true });
    const fetchMock = routedFetch([
      { url: "/api/programs/1/participants", method: "POST", result: { ok: true, body: {} } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: pricedProgram } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    expect(screen.queryByRole("tab", { name: "General" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Events" })).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Actions for Charlie Kid" }));
    expect(screen.queryByRole("menuitem", { name: "Remove" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Enroll" }));
    const modal = await screen.findByRole("dialog", { name: "Enroll Charlie Kid" });
    fireEvent.click(within(modal).getByLabelText("Store order matched by hand"));
    fireEvent.change(within(modal).getByLabelText(/Store order id/), { target: { value: "#12" } });
    expect(within(modal).getByRole("button", { name: "Enroll" })).toBeDisabled();
    fireEvent.click(within(modal).getByLabelText("Paid outside the store"));
    fireEvent.change(within(modal).getByLabelText(/Note/), { target: { value: "check 7" } });
    fireEvent.click(within(modal).getByRole("button", { name: "Enroll" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ personId: 102, basis: "OUTSIDE_PAYMENT", note: "check 7" }) }),
      ),
    );
  });

  it("lets a sysadmin add someone to a free program directly, with no payment to account for", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = routedFetch([
      { url: "/api/programs/1/eligible-participants", method: "GET", result: { ok: true, body: { members: [{ id: 777, name: "Gerry Grownup", ageWarning: null }] } } },
      { url: "/api/programs/1/participants", method: "POST", result: { ok: true, body: {} } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    fireEvent.change((await screen.findAllByPlaceholderText("Start typing to search..."))[1], { target: { value: "G" } });
    fireEvent.click(await screen.findByText("Gerry Grownup"));
    fireEvent.click(screen.getByRole("button", { name: "Enroll" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ personId: 777 }) }),
      ),
    );
    expect(screen.queryByRole("dialog", { name: "Enroll Gerry Grownup" })).not.toBeInTheDocument();
  });

  it("renders the parents above the emergency contacts, skipping a participant who leads their own household", async () => {
    const withParents = {
      ...programData,
      participants: [
        {
          personId: 501, status: "ACTIVE", pendingSince: null,
          person: {
            name: "Kid With Parents", email: "kid@example.com", phone: "5125559999",
            household: {
              householdMembers: [
                { id: 601, name: "Sam Smith", email: "sam@example.com", phone: "5125551111" },
                { id: 602, name: "Jamie Smith", email: null, phone: "5125552222" },
              ],
              emergencyContacts: [{ id: 1, name: "Aunt Ada", phone: "5125553333", relationship: "Aunt" }],
            },
          },
        },
        {
          personId: 603, status: "ACTIVE", pendingSince: null,
          person: {
            name: "Adult Lead", email: "adult@example.com", phone: "5125558888",
            household: {
              householdMembers: [{ id: 603, name: "Adult Lead", email: "adult@example.com", phone: "5125558888" }],
              emergencyContacts: [],
            },
          },
        },
      ],
    };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": withParents });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    const labels = await screen.findAllByText("Parent/Guardian:");
    expect(screen.getByText(/Sam Smith - 512-555-1111, sam@example.com; Jamie Smith - 512-555-2222/)).toBeInTheDocument();

    // The point of the issue: parents come first, emergency contacts after.
    // Both cards render a singular "Emergency Contact:"; [0] is this card's.
    const contacts = screen.getAllByText("Emergency Contact:")[0];
    expect(labels[0].compareDocumentPosition(contacts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // An adult who leads their own household is not listed as their own parent:
    // the second card's line reads N/A, not the adult's own name.
    expect(labels[1].parentElement).toHaveTextContent("Parent/Guardian: N/A");
    expect(screen.queryByText(/Adult Lead - /)).not.toBeInTheDocument();
  });

  it("renders participant phone/household/pending-since edge cases and removes on confirm", async () => {
    const detailedProgram = {
      ...programData,
      participants: [
        {
          personId: 401, status: "ACTIVE", joinedAt: null, pendingSince: null,
          person: { name: "No Phone Kid", email: "nophone@example.com", phone: null, household: { emergencyContacts: [] } },
        },
        {
          personId: 402, status: "ACTIVE", joinedAt: "2026-01-02T00:00:00.000Z", pendingSince: null,
          person: {
            name: "Two Contacts Kid", email: "two@example.com", phone: "5125550000",
            household: { emergencyContacts: [
              { id: 1, name: "Mom", phone: "5125551111", relationship: "Mother" },
              { id: 2, name: "Dad", phone: "5125552222", relationship: "Father" },
            ] },
          },
        },
        {
          personId: 403, status: "PENDING", joinedAt: null, pendingSince: null,
          person: { name: "Unknown Pending", email: "pend@example.com", phone: null },
        },
      ],
    };
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs/1": detailedProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    expect(await screen.findByText("Emergency Contact:")).toBeInTheDocument(); // singular, N/A
    expect(screen.getByText("Emergency Contacts:")).toBeInTheDocument(); // plural
    expect(screen.getByText(/Mom - 512-555-1111; Dad - 512-555-2222/)).toBeInTheDocument();
    expect(screen.getByText("Unknown")).toBeInTheDocument(); // pendingSince null

    await openRemove("No Phone Kid");
    const modal1 = await screen.findByRole("dialog", { name: "Remove Participant" });
    // An active place defaults to a withdrawal that keeps history.
    expect(within(modal1).getByRole("button", { name: "Withdrew: keep history" })).toHaveAttribute("data-variant", "filled");
    fireEvent.click(within(modal1).getByRole("button", { name: "Withdrew: keep history" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ personId: 401, mode: "withdraw" }) }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Remove Participant" })).not.toBeInTheDocument());

    await openRemove("Unknown Pending");
    const modal2 = await screen.findByRole("dialog", { name: "Remove Participant" });
    expect(within(modal2).getByRole("button", { name: "Never took part: remove" })).toHaveAttribute("data-variant", "filled");
    fireEvent.click(within(modal2).getByRole("button", { name: "Never took part: remove" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ personId: 403, mode: "remove" }) }),
      ),
    );
  });

  const pricedProgram = { ...programData, orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyVariantId: "v1" };

  it("hides Remove on a paid place from a sysadmin who is not on the Board", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": pricedProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Charlie Kid/);

    expect(screen.queryByRole("button", { name: "Actions for Alice Kid" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Charlie Kid" })).toBeEnabled();
  });

  it("hides Remove on a paid place in the Board member's own household", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 7 });
    const ownHousehold = {
      ...pricedProgram,
      participants: [
        { ...pricedProgram.participants[0], person: { ...pricedProgram.participants[0].person, householdId: 7 } },
        { personId: 103, status: "ACTIVE", pendingSince: null, person: { name: "Other Kid", email: "other@example.com", householdId: 8 } },
      ],
    };
    mockFetchJson({ "/api/programs/1": ownHousehold });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Other Kid/);

    expect(screen.queryByRole("button", { name: "Actions for Alice Kid" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Other Kid" })).toBeInTheDocument();
  });

  it("shows a participant's phone only when the roster sends one", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": {
      ...programData,
      participants: [
        { personId: 101, status: "ACTIVE", pendingSince: null, person: { name: "Adult Learner", email: "adult@example.com", phone: "5125551234" } },
        { personId: 104, status: "ACTIVE", pendingSince: null, person: { name: "Youth Learner", email: "youth@example.com", phone: null } },
      ],
    } });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Youth Learner/);

    expect(screen.getAllByText("Phone:")).toHaveLength(1);
    expect(screen.getByText("Phone:").parentElement).toHaveTextContent("Phone: 512-555-1234");
  });

  it("keeps Remove in the row menu, not on the row", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": programData });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Charlie Kid/);

    // The one bare Remove button left is the volunteer's.
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(1);
    await openRemove("Alice Kid");
    expect(await screen.findByRole("dialog", { name: "Remove Participant" })).toBeInTheDocument();
  });

  it("asks a Board member for a written reason before removing a paid place", async () => {
    setSession({ id: 1, isBoardMember: true });
    const fetchMock = mockFetchJson({ "/api/programs/1": pricedProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Charlie Kid/);

    await openRemove("Alice Kid");
    const modal = await screen.findByRole("dialog", { name: "Remove Participant" });
    const confirm = within(modal).getByRole("button", { name: "Withdrew: keep history" });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(modal).getByRole("textbox", { name: /Reason/ }), { target: { value: " Family moved away " } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ personId: 101, mode: "withdraw", reason: "Family moved away" }) }),
      ),
    );
  });

  // A place paid before the Board zeroed the price is still paid; the roster cannot
  // tell, so a Board member gives a reason for any active place.
  it("asks a Board member for a reason on an active place of a free program too", async () => {
    setSession({ id: 1, isBoardMember: true });
    const fetchMock = mockFetchJson({ "/api/programs/1": programData });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Charlie Kid/);

    await openRemove("Alice Kid");
    const modal = await screen.findByRole("dialog", { name: "Remove Participant" });
    expect(within(modal).getByRole("button", { name: "Never took part: remove" })).toBeDisabled();
    fireEvent.change(within(modal).getByRole("textbox", { name: /Reason/ }), { target: { value: "Paid before the price was zeroed" } });
    fireEvent.click(within(modal).getByRole("button", { name: "Never took part: remove" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ personId: 101, mode: "remove", reason: "Paid before the price was zeroed" }) }),
      ),
    );
  });

  it("surfaces the server error when removing a pending participant is rejected", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = routedFetch([
      {
        url: "/api/programs/1/participants", method: "DELETE",
        result: { ok: false, status: 403, body: { error: "Forbidden: Not authorized to remove this participant" } },
      },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Charlie Kid/);

    await openRemove("Charlie Kid");
    const modal = await screen.findByRole("dialog", { name: "Remove Participant" });
    fireEvent.click(within(modal).getByRole("button", { name: "Never took part: remove" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/programs/1/participants",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ personId: 102, mode: "remove" }) }),
      ),
    );
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "Forbidden: Not authorized to remove this participant" }),
      ),
    );
    // The row is still there — the failed removal must not look like it worked.
    expect(screen.getByText(/Charlie Kid/)).toBeInTheDocument();
  });

  it("surfaces a network error when the remove request throws", async () => {
    setSession({ id: 1, isSysadmin: true });
    routedFetch([
      { url: "/api/programs/1/participants", method: "DELETE", result: { throws: true } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Charlie Kid/);

    await openRemove("Charlie Kid");
    const modal = await screen.findByRole("dialog", { name: "Remove Participant" });
    fireEvent.click(within(modal).getByRole("button", { name: "Never took part: remove" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again." }),
      ),
    );
  });

  it("surfaces the server error when removing a volunteer is rejected", async () => {
    setSession({ id: 1, isSysadmin: true });
    routedFetch([
      { url: "/api/programs/1/volunteers", method: "DELETE", result: { ok: false, status: 500, body: {} } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Vera Volunteer/);

    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);
    const modal = await screen.findByRole("dialog", { name: "Remove Volunteer" });
    fireEvent.click(within(modal).getByRole("button", { name: "Remove" }));

    // No `error` in the body -> the kit's fixed text.
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "Something went wrong. Try again." }),
      ),
    );
  });

  it("surfaces a DELETE notice/warning as a notification, but stays quiet on a bare success", async () => {
    setSession({ id: 1, isSysadmin: true });
    const responses = [
      { notice: "Seat freed. Add +1 in Shopify." },
      { warning: "Shopify inventory release failed." },
      { success: true },
    ];
    let call = 0;
    routedFetch([
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: programData } },
      { url: "/api/programs/1/participants", method: "DELETE", result: () => ({ ok: true, body: responses[call++] }) },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Alice Kid/);

    // 1st remove -> notice
    await openRemove("Alice Kid");
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Remove Participant" })).getByRole("button", { name: "Never took part: remove" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "yellow", message: "Seat freed. Add +1 in Shopify." })),
    );

    // 2nd remove -> warning
    await openRemove("Alice Kid");
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Remove Participant" })).getByRole("button", { name: "Never took part: remove" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "yellow", message: "Shopify inventory release failed." })),
    );

    // 3rd remove -> bare success, no further notification
    const before = (notifications.show as jest.Mock).mock.calls.length;
    await openRemove("Alice Kid");
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Remove Participant" })).getByRole("button", { name: "Never took part: remove" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Remove Participant" })).not.toBeInTheDocument());
    expect((notifications.show as jest.Mock).mock.calls.length).toBe(before);
  });

  it("shows past-confirmed and future events distinctly, and can schedule a new session", async () => {
    const futureStart = Date.now() + 7 * 86400000;
    const eventsProgram = {
      ...programData,
      events: [
        { id: 301, name: "Old Confirmed", startAt: "2026-01-01T18:00:00.000Z", endAt: "2026-01-01T20:00:00.000Z", attendanceConfirmedAt: "2026-01-02T00:00:00.000Z" },
        { id: 302, name: "Future Session", startAt: new Date(futureStart).toISOString(), endAt: new Date(futureStart + 2 * 3600000).toISOString(), attendanceConfirmedAt: null },
      ],
    };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": eventsProgram });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Events" }));

    expect(await screen.findByRole("link", { name: "Attendance →" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit Event →" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "+ Schedule Session(s)" }));
    expect(router.push).toHaveBeenCalledWith("/program-ops/sessions/new?programId=1");
  });

  it("runs the QR download and external-link actions, and the header back button navigates", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs/1": programData });
    window.open = jest.fn();
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: /Download QR Code/ }));
    fireEvent.click(screen.getByRole("button", { name: /Public Details Page/ }));
    expect(window.open).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "← Back to Programs" }));
    expect(router.push).toHaveBeenCalledWith("/program-ops/programs");
  });

  describe("membership year", () => {
    // jsdom lacks scrollIntoView, which Mantine's Select/Combobox calls on open.
    beforeAll(() => {
      window.HTMLElement.prototype.scrollIntoView = jest.fn();
    });
    // Crosses 1 September 2026; one ACTIVE (paid) place in programData.
    const crossingProgram = { ...programData, startAt: "2026-06-01T00:00:00.000Z", endAt: "2026-10-01T00:00:00.000Z", appliesToYear: 2025 };
    const setup = () => {
      setSession({ id: 1, isBoardMember: true });
      return routedFetch([
        { url: "/api/settings/membership", result: { ok: true, body: { settings: { BoardSettings: { orgMembershipYearBoundary: "2000-09-01T00:00:00.000Z" }, MembershipYearVariant: [] } } } },
        { url: "/api/programs/1", method: "GET", result: { ok: true, body: crossingProgram } },
        { url: "/api/programs/1", method: "PATCH", result: { ok: true, body: {} } },
      ]);
    };
    const patched = (fetchMock: jest.Mock) => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");

    it("asks before saving a changed year on a program with paid places, naming how many", async () => {
      const fetchMock = setup();
      jest.mocked(modals.openConfirmModal).mockClear();
      renderPage();
      fireEvent.click(await screen.findByDisplayValue("2025-2026"));
      fireEvent.click(screen.getByText("2026-2027", { selector: '[role="option"] span' }));
      fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));

      expect(modals.openConfirmModal).toHaveBeenCalledTimes(1);
      const asked = jest.mocked(modals.openConfirmModal).mock.calls[0][0];
      expect(renderWithProviders(<>{asked.children}</>).container).toHaveTextContent("1 paid place was priced against 2025-2026.");
      expect(patched(fetchMock)).toHaveLength(0);

      act(() => asked.onConfirm?.());
      await waitFor(() => expect(patched(fetchMock)).toHaveLength(1));
      expect(JSON.parse(String((patched(fetchMock)[0][1] as RequestInit).body)).appliesToYear).toBe(2026);
    });

    it("drops a year the new dates no longer touch and blocks saving until one is chosen", async () => {
      const fetchMock = setup();
      renderPage();
      await screen.findByDisplayValue("2025-2026");

      fireEvent.change(screen.getByLabelText("Start Date"), { target: { value: "2027-06-01" } });
      fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2027-10-01" } });

      expect(screen.queryByDisplayValue("2025-2026")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Save Settings" })).toBeDisabled();
      expect(patched(fetchMock)).toHaveLength(0);
    });

    it("does not pre-select a derived year when single-year dates are moved across the boundary", async () => {
      setSession({ id: 1, isBoardMember: true });
      routedFetch([
        { url: "/api/settings/membership", result: { ok: true, body: { settings: { BoardSettings: { orgMembershipYearBoundary: "2000-09-01T00:00:00.000Z" }, MembershipYearVariant: [] } } } },
        { url: "/api/programs/1", method: "GET", result: { ok: true, body: { ...crossingProgram, endAt: "2026-08-15T00:00:00.000Z" } } },
      ]);
      renderPage();
      await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

      fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2026-10-01" } });

      expect(await screen.findByPlaceholderText("Choose the year")).toHaveValue("");
      expect(screen.getByRole("button", { name: "Save Settings" })).toBeDisabled();
    });

    it("blocks saving once a half-typed start year follows a chosen year", async () => {
      setup();
      renderPage();
      await screen.findByDisplayValue("2025-2026");

      fireEvent.change(screen.getByLabelText("Start Date"), { target: { value: "0002-06-01" } });
      expect(screen.getByRole("button", { name: "Save Settings" })).toBeDisabled();

      fireEvent.change(screen.getByLabelText("Start Date"), { target: { value: "2026-06-01" } });
      expect(screen.getByRole("button", { name: "Save Settings" })).toBeEnabled();
    });

    it("saves an unchanged year without asking", async () => {
      const fetchMock = setup();
      jest.mocked(modals.openConfirmModal).mockClear();
      renderPage();
      await screen.findByDisplayValue("2025-2026");

      fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
      await waitFor(() => expect(patched(fetchMock)).toHaveLength(1));
      expect(modals.openConfirmModal).not.toHaveBeenCalled();
    });
  });
});

describe("program prices", () => {
  const MEMBER = "Treehouse Member Price ($)";
  const FULL = "Full Price ($)";
  const MEMBERS_ONLY = "Treehouse Members-Only Program";
  const priced = { ...programData, participants: [], orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000, shopifyVariantId: "v1" };
  const membersOnly = { ...priced, orgMemberOnly: true, nonOrgMemberPriceCents: 4000 };
  const board = { id: 1, isBoardMember: true };

  async function open(program: object, user: { id: number; isBoardMember?: boolean }) {
    setSession(user);
    const fetchMock = routedFetch([
      { url: "/api/programs/1", method: "PATCH", result: { ok: true, body: {} } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: program } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    return async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
      const isPatch = ([, init]: unknown[]) => (init as RequestInit | undefined)?.method === "PATCH";
      await waitFor(() => expect(fetchMock.mock.calls.some(isPatch)).toBe(true));
      return JSON.parse(String((fetchMock.mock.calls.find(isPatch)![1] as RequestInit).body));
    };
  }

  it("lets the Board change a price while nobody holds a place, sending only what changed", async () => {
    const save = await open(priced, board);
    fireEvent.change(screen.getByLabelText(/^Full Price/), { target: { value: "60" } });
    const body = await save();
    expect(body).toMatchObject({ nonOrgMemberPrice: "60" });
    expect(body).not.toHaveProperty("orgMemberPrice");
  });

  it("keeps a typed $0 price after leaving the field, and saves it", async () => {
    const save = await open(priced, board);
    for (const label of [/^Treehouse Member Price/, /^Full Price/]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: "0" } });
      fireEvent.blur(screen.getByLabelText(label));
      expect(screen.getByLabelText(label)).toHaveValue("0");
    }
    expect(await save()).toMatchObject({ orgMemberPrice: "0", nonOrgMemberPrice: "0" });
  });

  it("locks the prices, saying why, once people hold places", async () => {
    await open({ ...priced, participants: programData.participants }, board);
    expect(screen.getByLabelText(MEMBER)).toBeDisabled();
    expect(screen.getByLabelText(FULL)).toBeDisabled();
    expect(screen.getByText(/price is locked because 2 people hold places/)).toBeInTheDocument();
  });

  it("locks the prices for a leader, who can't open a paid members-only program either", async () => {
    await open(membersOnly, { id: 5 });
    expect(screen.getByLabelText(MEMBER)).toBeDisabled();
    expect(screen.getByText("Only the Board can change the price.")).toBeInTheDocument();
    expect(screen.getByLabelText(MEMBERS_ONLY)).toBeDisabled();
  });

  it("shows and sends only the member price on a members-only program", async () => {
    const save = await open(membersOnly, board);
    expect(screen.queryByLabelText(/^Full Price/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(MEMBER), { target: { value: "45" } });
    const body = await save();
    expect(body).toMatchObject({ orgMemberPrice: "45" });
    expect(body).not.toHaveProperty("nonOrgMemberPrice");
  });

  it("asks for a full price to open a members-only program, even with places held", async () => {
    const save = await open({ ...membersOnly, participants: programData.participants }, board);
    fireEvent.click(screen.getByLabelText(MEMBERS_ONLY));
    const full = screen.getByLabelText(/^Full Price/);
    expect(full).toBeEnabled();
    expect(full).toBeRequired();
    expect(full).toHaveValue("");
    expect(screen.getByLabelText(/^Treehouse Member Price/)).toBeDisabled();
    fireEvent.change(full, { target: { value: "70" } });
    const body = await save();
    expect(body).toMatchObject({ orgMemberOnly: false, nonOrgMemberPrice: "70" });
    expect(body).not.toHaveProperty("orgMemberPrice");
  });

  it("clears both prices when the Board makes a program free", async () => {
    const save = await open(priced, board);
    fireEvent.click(screen.getByLabelText("This is a free program"));
    expect(await save()).toMatchObject({ orgMemberPrice: null, nonOrgMemberPrice: null });
  });
});

describe("refusals named before the save", () => {
  beforeAll(() => {
    window.HTMLElement.prototype.scrollIntoView = jest.fn();
  });
  const unsold = { ...programData, participants: [], orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000 };

  async function open(program: object, user: { id: number; isBoardMember?: boolean; isSysadmin?: boolean }) {
    setSession(user);
    const fetchMock = routedFetch([
      { url: "/api/settings/membership", result: { body: { settings: { BoardSettings: { orgMembershipYearBoundary: "2000-09-01T00:00:00.000Z" }, MembershipYearVariant: [] } } } },
      { url: "/api/programs/1", method: "PATCH", result: { body: {} } },
      { url: "/api/programs/1", method: "GET", result: { body: program } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    return () => fetchMock.mock.calls
      .filter(([, init]) => init?.method === "PATCH")
      .map(([, init]) => JSON.parse(String(init?.body)));
  }
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
  const choose = async (select: string, option: string) => {
    fireEvent.click(screen.getByRole("textbox", { name: select }));
    fireEvent.click(await screen.findByText(option, { selector: '[role="option"] span' }));
  };

  it("keeps an ended program from an earlier phase or open enrollment, each on its own select", async () => {
    const sent = await open({ ...unsold, phase: "FINISHED", enrollmentStatus: "CLOSED" }, { id: 1, isBoardMember: true });
    await choose("Program Phase", "Upcoming (Published)");
    expect(screen.getByRole("textbox", { name: "Program Phase" })).toHaveAccessibleDescription("This program has ended, so it can't return to an earlier phase.");
    save();
    await choose("Program Phase", "Finished");
    await choose("Enrollment Status", "Open for Enrollment");
    expect(screen.getByRole("textbox", { name: "Program Phase" })).not.toHaveAccessibleDescription();
    expect(screen.getByRole("textbox", { name: "Enrollment Status" })).toHaveAccessibleDescription("This program has ended, so enrollment can't be opened.");
    save();
    expect(sent()).toHaveLength(0);
  });

  it("asks a Board member for the year on the year field when the dates cross", async () => {
    await open({ ...unsold, appliesToYear: 2025 }, { id: 1, isBoardMember: true });
    fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2026-10-01" } });
    expect(await screen.findByText("These dates cross the membership year boundary. Choose the membership year from the budget approval: 2025-2026 or 2026-2027.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Settings" })).toBeDisabled();
  });

  it("sends a sysadmin off the Board to the Board when the dates cross", async () => {
    await open({ ...unsold, appliesToYear: 2025 }, { id: 1, isSysadmin: true });
    fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2026-10-01" } });
    expect(await screen.findByText(YEAR_FROM_THE_BOARD)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Settings" })).toBeDisabled();
  });

  it("leaves crossing dates to the server for a leader, whose page has no year boundary", async () => {
    const sent = await open({ ...unsold, appliesToYear: 2025 }, { id: 5 });
    fireEvent.change(screen.getByLabelText("End Date"), { target: { value: "2026-10-01" } });
    expect(screen.queryByText(YEAR_FROM_THE_BOARD)).not.toBeInTheDocument();
    save();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ endAt: "2026-10-01" });
  });

  it("names a bad price on its own box as it is typed, and sends nothing", async () => {
    const sent = await open(unsold, { id: 1, isBoardMember: true });
    fireEvent.change(screen.getByLabelText(/^Full Price/), { target: { value: "-5" } });
    expect(screen.getByLabelText(/^Full Price/)).toHaveAccessibleDescription(PRICE_INVALID);
    expect(screen.getByLabelText(/^Treehouse Member Price/)).not.toHaveAccessibleDescription();
    save();
    expect(sent()).toHaveLength(0);
  });

  it("sends a plain valid save as the form holds it", async () => {
    const sent = await open({ ...unsold, appliesToYear: 2025 }, { id: 1, isBoardMember: true });
    fireEvent.change(screen.getByLabelText("Minimum Age (Optional)"), { target: { value: "12" } });
    save();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toEqual({
      startAt: "2026-01-10", endAt: "2026-05-10", minAge: 12, maxAge: 18, maxParticipants: 20,
      phase: "RUNNING", enrollmentStatus: "OPEN", orgMemberOnly: false, publiclyVisible: false, announceOnOpen: false, leadMentorId: 5,
    });
  });
});

describe("a load that lands while the Board is editing", () => {
  const patchBody = (fetchMock: jest.Mock) => {
    const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
  };

  it("keeps a typed Off-Sale date when a re-read answers after it, and saves it", async () => {
    setSession({ id: 1, isBoardMember: true });
    let reads = 0;
    const fetchMock = routedFetch([
      { url: "/api/programs/1/eligible-participants", result: { ok: true, body: { members: [{ id: 555, name: "Wendy West", ageWarning: null }] } } },
      { url: "/api/programs/1/volunteers", method: "POST", result: { ok: true, body: {} } },
      { url: "/api/programs/1", method: "PATCH", result: { ok: true, body: {} } },
      // Every read after the first answers changed data, so only the edited form's guard keeps the typing.
      { url: "/api/programs/1", method: "GET", result: () => { reads += 1; return { ok: true, body: reads === 1 ? programData : { ...programData, maxParticipants: 21, shopifyProductId: "80000000001" } }; } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.change(screen.getByLabelText("Off-Sale Date"), { target: { value: "2026-01-03" } });

    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    fireEvent.change((await screen.findAllByPlaceholderText("Start typing to search..."))[0], { target: { value: "Wendy" } });
    fireEvent.click(await screen.findByText("Wendy West"));
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    await waitFor(() => expect(reads).toBe(3));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(screen.getByLabelText("Off-Sale Date")).toHaveValue("2026-01-03");
    expect(screen.getByLabelText("Max Participants (Optional)")).toHaveValue("20");
    // The unedited Shopify form takes the late read.
    expect(screen.getByLabelText("Product ID (optional)")).toHaveValue("80000000001");
    fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(patchBody(fetchMock)).toEqual(expect.objectContaining({ offSaleAt: "2026-01-03" })));
  });

  it("sends no price from a form that never edited one, though Sync to Shopify filled the full price in meanwhile", async () => {
    setSession({ id: 1, isBoardMember: true });
    const stuck = { ...programData, orgMemberOnly: true, orgMemberPriceCents: 5000, nonOrgMemberPriceCents: null, shopifyVariantId: null };
    let synced = false;
    const fetchMock = routedFetch([
      { url: "/api/programs/1/sync-shopify", method: "POST", result: () => { synced = true; return { ok: true, body: {} }; } },
      { url: "/api/programs/1", method: "PATCH", result: { ok: true, body: {} } },
      { url: "/api/programs/1", method: "GET", result: () => ({ ok: true, body: synced ? { ...stuck, nonOrgMemberPriceCents: 5000, shopifyVariantId: "v1" } : stuck }) },
    ]);
    renderPage();
    fireEvent.change(await screen.findByLabelText("Off-Sale Date"), { target: { value: "2026-01-03" } });
    fireEvent.click(screen.getByRole("button", { name: "Sync to Shopify" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sync to Shopify" })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(patchBody(fetchMock)).toEqual(expect.objectContaining({ offSaleAt: "2026-01-03" })));
    expect(patchBody(fetchMock)).not.toHaveProperty("orgMemberPrice");
    expect(patchBody(fetchMock)).not.toHaveProperty("nonOrgMemberPrice");
  });

  it("keeps typed Shopify identifiers when a re-read with changed data answers after them", async () => {
    setSession({ id: 1, isBoardMember: true });
    let reads = 0;
    routedFetch([
      { url: "/api/programs/1/eligible-participants", result: { ok: true, body: { members: [{ id: 555, name: "Wendy West", ageWarning: null }] } } },
      { url: "/api/programs/1/volunteers", method: "POST", result: { ok: true, body: {} } },
      { url: "/api/programs/1", method: "GET", result: () => { reads += 1; return { ok: true, body: reads === 1 ? programData : { ...programData, maxParticipants: 21, shopifyProductId: "80000000001" } }; } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.change(screen.getByLabelText("Product ID (optional)"), { target: { value: "80000000999" } });

    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    fireEvent.change((await screen.findAllByPlaceholderText("Start typing to search..."))[0], { target: { value: "Wendy" } });
    fireEvent.click(await screen.findByText("Wendy West"));
    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]);
    await waitFor(() => expect(reads).toBe(3));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(screen.getByLabelText("Product ID (optional)")).toHaveValue("80000000999");
    // The unedited general form takes the late read.
    expect(screen.getByLabelText("Max Participants (Optional)")).toHaveValue("21");
  });

  it("keeps the newer read when an older one answers last", async () => {
    setSession({ id: 1, isSysadmin: true });
    const notCore = { ...programData, volunteers: [{ ...programData.volunteers[0], isCore: false }] };
    let reads = 0;
    let finishOlder: () => void = () => {};
    const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, ...jsonBody(body) }) as Response;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") return answer({});
      if (!String(input).endsWith("/api/programs/1")) return answer({}, 404);
      reads += 1;
      // The write's own invalidation starts read 2; the page's awaited reload starts read 3.
      if (reads === 2) return new Promise<Response>((resolve) => { finishOlder = () => resolve(answer(programData)); });
      return answer(notCore);
    }) as unknown as typeof fetch;
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));

    fireEvent.click(await screen.findByLabelText("Core Volunteer"));
    await waitFor(() => expect(reads).toBe(3));
    await waitFor(() => expect(screen.getByLabelText("Core Volunteer")).toBeEnabled());
    expect(screen.getByLabelText("Core Volunteer")).not.toBeChecked();

    await act(async () => { finishOlder(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByLabelText("Core Volunteer")).not.toBeChecked();
  });

  it("reseeds the form from the read that follows a save", async () => {
    setSession({ id: 1, isBoardMember: true });
    let saved = false;
    routedFetch([
      { url: "/api/programs/1", method: "PATCH", result: () => { saved = true; return { ok: true, body: {} }; } },
      { url: "/api/programs/1", method: "GET", result: () => ({ ok: true, body: saved ? { ...programData, maxParticipants: 25 } : programData }) },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });

    fireEvent.change(screen.getByLabelText("Max Participants (Optional)"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(screen.getByLabelText("Max Participants (Optional)")).toHaveValue("25"));
  });
});

describe("the reservations tab", () => {
  const routes = () => routedFetch([
    { url: "/api/programs/1/administrators", result: { ok: true, body: { administrators: [] } } },
    { url: "/api/programs/1", method: "GET", result: { ok: true, body: { ...programData, previousRunId: null, remindersSaved: false } } },
  ]);

  it("gives the Board the switches, the schedule, administrators and reserving", async () => {
    setSession({ id: 1, isBoardMember: true });
    routes();
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Reservations" }));
    expect(await screen.findByText("Board settings")).toBeInTheDocument();
    expect(screen.getByText("Not saved yet")).toBeInTheDocument();
    expect(await screen.findByText("No administrators.")).toBeInTheDocument();
    expect(screen.getByText("Reserve a place")).toBeInTheDocument();
  });

  it("gives the leader everything but the Board's switches", async () => {
    setSession({ id: 5 });
    routes();
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Reservations" }));
    expect(await screen.findByText("Confirmation reminders")).toBeInTheDocument();
    expect(screen.queryByText("Board settings")).not.toBeInTheDocument();
  });

  const taking = { ...programData, reservationsEnabled: true, confirmationDeadline: "2099-01-01T00:00:00.000Z", remindersSaved: true };
  async function openTab(program: object) {
    setSession({ id: 5 });
    const fetchMock = routedFetch([
      { url: "/api/programs/1/administrators", result: { body: { administrators: [] } } },
      { url: "/api/programs/1/eligible-participants", result: { body: { members: [{ id: 555, name: "Wendy West", ageWarning: null }] } } },
      { url: "/api/programs/1", method: "PATCH", result: { body: {} } },
      { url: "/api/programs/1", method: "GET", result: { body: program } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Reservations" }));
    await screen.findByText("Reserve a place");
    return () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([, init]) => JSON.parse(String(init?.body)));
  }
  const pickWendy = async () => {
    fireEvent.change(screen.getByRole("textbox", { name: "Person" }), { target: { value: "Wendy" } });
    fireEvent.click(await screen.findByText("Wendy West"));
  };

  it("names bad reminder days on the box and sends nothing, then sends good ones", async () => {
    const sent = await openTab(taking);
    const days = screen.getByLabelText("Days before the deadline");
    const saveDays = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(days).not.toHaveAccessibleDescription();
    saveDays();
    expect(days).toHaveAccessibleDescription("Choose at least one day before the deadline to remind families.");
    fireEvent.change(days, { target: { value: "3, x" } });
    expect(days).toHaveAccessibleDescription("Each reminder is a whole number of days from 1 to 365 before the deadline.");
    saveDays();
    expect(sent()).toHaveLength(0);
    fireEvent.change(days, { target: { value: "14, 3" } });
    saveDays();
    await waitFor(() => expect(sent()).toEqual([{ confirmationReminderDays: [14, 3] }]));
  });

  it.each([
    ["reservations are off", { reservationsEnabled: false }, RESERVATIONS_OFF],
    ["the deadline has passed", { confirmationDeadline: "2020-01-01T00:00:00.000Z" }, NO_FUTURE_DEADLINE],
    ["the reminders are not saved", { remindersSaved: false }, REMINDERS_FIRST],
  ])("keeps Reserve off, saying why, when %s", async (_label, change, reason) => {
    await openTab({ ...taking, ...change });
    await pickWendy();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reserve" })).toBeDisabled();
  });

  it("turns Reserve on for a picked person when the run takes reservations", async () => {
    await openTab(taking);
    await pickWendy();
    await waitFor(() => expect(screen.getByRole("button", { name: "Reserve" })).toBeEnabled());
  });
});

describe("the check-lapsed badge", () => {
  const staff = {
    ...programData,
    volunteers: [
      { personId: 201, isCore: true, person: { name: "Vera Volunteer", email: "vera@example.com" } },
      { personId: 202, isCore: false, person: { name: "Cal Current", email: "cal@example.com" } },
    ],
    staffChecks: [
      { personId: 201, bgCheckLapsed: true },
      { personId: 202, bgCheckLapsed: false },
      { personId: 401, bgCheckLapsed: true },
      { personId: 402, bgCheckLapsed: false },
    ],
  };
  const row = (name: string) => screen.getByText(name, { exact: false }).closest(".mantine-Group-root") as HTMLElement;

  it("marks only the lapsed volunteers on the roster", async () => {
    setSession({ id: 5 });
    mockFetchJson({ "/api/programs/1": staff });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    await screen.findByText(/Vera Volunteer/);

    expect(within(row("Vera Volunteer")).getByText("Check lapsed")).toBeInTheDocument();
    expect(within(row("Cal Current")).queryByText("Check lapsed")).not.toBeInTheDocument();
    expect(screen.getAllByText("Check lapsed")).toHaveLength(1);
  });

  it("marks only the lapsed administrators on the reservations tab", async () => {
    setSession({ id: 5 });
    routedFetch([
      { url: "/api/programs/1/administrators", result: { ok: true, body: { administrators: [
        { personId: 401, person: { name: "Lapsed Admin" } },
        { personId: 402, person: { name: "Current Admin" } },
      ] } } },
      { url: "/api/programs/1", method: "GET", result: { ok: true, body: staff } },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Reservations" }));
    await screen.findByText("Lapsed Admin");

    expect(within(row("Lapsed Admin")).getByText("Check lapsed")).toBeInTheDocument();
    expect(within(row("Current Admin")).queryByText("Check lapsed")).not.toBeInTheDocument();
  });

  it("shows no badge when the response carries no checks", async () => {
    setSession({ id: 1, isFinance: true });
    mockFetchJson({ "/api/programs/1": { ...staff, staffChecks: [] } });
    renderPage();
    await screen.findByText(/Vera Volunteer/);
    expect(screen.queryByText("Check lapsed")).not.toBeInTheDocument();
  });
});

describe("people in the viewer's own household on the roster", () => {
  const priced = { ...programData, orgMemberPriceCents: 10000, nonOrgMemberPriceCents: 15000 };
  const volunteers = [
    { personId: 201, isCore: true, person: { name: "Cora Core", email: "cora@example.com" } },
    { personId: 202, isCore: false, person: { name: "Rel Relative", email: "rel@example.com" } },
    { personId: 203, isCore: false, person: { name: "Ola Outsider", email: "ola@example.com" } },
  ];
  const staffChecks = [
    { personId: 201, bgCheckLapsed: false, ownHousehold: true },
    { personId: 202, bgCheckLapsed: false, ownHousehold: true },
    { personId: 203, bgCheckLapsed: false, ownHousehold: false },
  ];
  const VOLUNTEER_PICKER = 0;
  const PARTICIPANT_PICKER = 1;

  async function openRoster(program: object) {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({
      "/api/programs/1/eligible-participants": { members: [
        { id: 555, name: "Fay Family", ageWarning: null, ownHousehold: true },
        { id: 556, name: "Olly Other", ageWarning: null, ownHousehold: false },
      ] },
      "/api/programs/1": program,
    });
    renderPage();
    await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
  }

  async function pick(picker: number, name: string) {
    fireEvent.change((await screen.findAllByPlaceholderText("Start typing to search..."))[picker], { target: { value: "y" } });
    fireEvent.click(await screen.findByText(name));
  }

  it("keeps Add off, saying why, for a volunteer pick in the household, and on for someone else", async () => {
    await openRoster(programData);
    await pick(VOLUNTEER_PICKER, "Fay Family");
    expect(screen.getByText(SELF_GRANT_REFUSAL_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await pick(VOLUNTEER_PICKER, "Olly Other");
    expect(screen.queryByText(SELF_GRANT_REFUSAL_MESSAGE)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add" })).toBeEnabled();
  });

  it("keeps Enroll off, saying why, for a participant pick in the household on a priced program, and on for someone else", async () => {
    await openRoster(priced);
    await pick(PARTICIPANT_PICKER, "Fay Family");
    expect(screen.getByText(OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enroll" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await pick(PARTICIPANT_PICKER, "Olly Other");
    expect(screen.queryByText(OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enroll" })).toBeEnabled();
  });

  it("leaves Enroll on for a household member on a free program, which the server allows", async () => {
    await openRoster(programData);
    await pick(PARTICIPANT_PICKER, "Fay Family");
    expect(screen.queryByText(OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enroll" })).toBeEnabled();
  });

  it("turns Core Volunteer off only while unchecked, with the reason, and still offers Remove", async () => {
    await openRoster({ ...programData, volunteers, staffChecks });
    await screen.findByText(/Cora Core/);

    // Core volunteers list first, then the roster's own order.
    const [core, relative, outsider] = screen.getAllByLabelText("Core Volunteer");
    expect(core).toBeChecked();
    expect(core).toBeEnabled();
    expect(relative).not.toBeChecked();
    expect(relative).toBeDisabled();
    expect(outsider).toBeEnabled();
    expect(screen.getAllByText(SELF_GRANT_REFUSAL_MESSAGE)).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(volunteers.length);
  });
});
