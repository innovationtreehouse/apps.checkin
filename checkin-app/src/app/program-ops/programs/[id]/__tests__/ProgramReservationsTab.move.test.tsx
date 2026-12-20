jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { renderWithProviders, resetRtl } from "@/test-helpers/rtl";
import { ProgramReservationsTab } from "../ProgramReservationsTab";
import { APP_TIMEZONE, calendarDayIn } from "@/lib/time";
import type { ProgramDetail } from "../page";

type Participant = ProgramDetail["participants"][number];

const participant = (personId: number, name: string, status: string): Participant => ({
  personId, status, pendingSince: null,
  person: { name, email: `${personId}@example.com`, householdId: personId },
});

const program: ProgramDetail = {
  id: 1, name: "Robotics Fall", startAt: "2026-09-01T00:00:00.000Z", endAt: "2026-12-01T00:00:00.000Z",
  appliesToYear: 2026, offSaleAt: null, leadMentorId: 5, phase: "UPCOMING", enrollmentStatus: "OPEN",
  minAge: null, maxAge: null, maxParticipants: 10, orgMemberOnly: false, publiclyVisible: true, announceOnOpen: false,
  participants: [participant(101, "Rae Served", "RESERVED"), participant(102, "Pat Paid", "ACTIVE")],
  volunteers: [], events: [], leadMentor: null, orgMemberPriceCents: null, nonOrgMemberPriceCents: null,
  shopifyProductId: null, shopifyVariantId: null, previousRunId: null, previousRun: null, nextRun: null,
  ongoing: false, reservationsEnabled: true, confirmationDeadline: null, confirmationReminderDays: [], remindersSaved: true,
};

const DAY = 86_400_000;
const today = calendarDayIn(new Date(), APP_TIMEZONE).getTime();
const day = (offset: number) => new Date(today + offset * DAY).toISOString();

const RUNS = [
  { id: 1, name: "Robotics Fall", phase: "UPCOMING", reservationsEnabled: true, confirmationDeadline: day(30) },
  { id: 2, name: "Robotics Spring", phase: "PLANNING", reservationsEnabled: true, confirmationDeadline: day(30) },
  { id: 3, name: "Robotics Closed", phase: "PLANNING", reservationsEnabled: false, confirmationDeadline: day(30) },
  { id: 4, name: "Robotics Undated", phase: "PLANNING", reservationsEnabled: true, confirmationDeadline: null },
  { id: 5, name: "Robotics Lapsed", phase: "PLANNING", reservationsEnabled: true, confirmationDeadline: day(-1) },
  { id: 6, name: "Robotics Today", phase: "PLANNING", reservationsEnabled: true, confirmationDeadline: day(0) },
  { id: 7, name: "Robotics Tomorrow", phase: "PLANNING", reservationsEnabled: true, confirmationDeadline: day(1) },
  { id: 8, name: "Robotics Unreminded", phase: "PLANNING", reservationsEnabled: true, confirmationDeadline: day(30) },
];
const UNREMINDED = 8;
const STAFFED = {
  programs: {
    Program: RUNS,
    ProgramReservationSetup: RUNS.map((r) => ({ programId: r.id, remindersSaved: r.id !== UNREMINDED })),
  },
};

function respond(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

function fetchWith(move: Response) {
  const fn = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.includes("/reservations/101/move") && init?.method === "POST") return move;
    if (url.includes("/reservation-staffed")) return respond(200, STAFFED);
    return respond(200, {});
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

function renderTab(reload = jest.fn(async () => {})) {
  renderWithProviders(<ProgramReservationsTab programId="1" program={program} isSysAdminOrBoard={false} isLeader={false} reload={reload} />);
  return reload;
}

async function pickSpring() {
  fireEvent.click(screen.getByRole("button", { name: "Move to…" }));
  fireEvent.click(await screen.findByRole("textbox", { name: "Move Rae Served to" }));
  fireEvent.click(await screen.findByText("Robotics Spring"));
}

beforeEach(() => resetRtl());

describe("Move to… on a reservation", () => {
  it("is offered on the RESERVED row only", () => {
    fetchWith(respond(200, {}));
    renderTab();
    expect(screen.getAllByRole("button", { name: "Move to…" })).toHaveLength(1);
    expect(screen.getByText("Rae Served")).toBeInTheDocument();
    expect(screen.queryByText("Pat Paid")).not.toBeInTheDocument();
  });

  it("lists other runs that take reservations, calls the move route and refreshes", async () => {
    const fetchMock = fetchWith(respond(200, { reserved: 1, confirmationDeadline: null, insideReminderWindow: false }));
    const reload = renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Move to…" }));
    fireEvent.click(await screen.findByRole("textbox", { name: "Move Rae Served to" }));
    expect(await screen.findByText("Robotics Spring")).toBeInTheDocument();
    expect(screen.queryByText("Robotics Closed")).not.toBeInTheDocument();
    expect(screen.queryAllByText("Robotics Fall")).toHaveLength(0);
    fireEvent.click(screen.getByText("Robotics Spring"));
    fireEvent.click(screen.getByRole("button", { name: "Move" }));

    await waitFor(() => expect(reload).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([url]) => url.toString().includes("/move"));
    expect(call?.[0].toString()).toContain("/api/programs/2/reservations/101/move");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ fromProgramId: 1 });
  });

  it("hides runs with no confirmation deadline or one today or earlier, and shows later ones", async () => {
    fetchWith(respond(200, {}));
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Move to…" }));
    fireEvent.click(await screen.findByRole("textbox", { name: "Move Rae Served to" }));
    expect(await screen.findByText("Robotics Spring")).toBeInTheDocument();
    expect(screen.getByText("Robotics Tomorrow")).toBeInTheDocument();
    expect(screen.queryByText("Robotics Today")).not.toBeInTheDocument();
    expect(screen.queryByText("Robotics Undated")).not.toBeInTheDocument();
    expect(screen.queryByText("Robotics Lapsed")).not.toBeInTheDocument();
  });

  it("hides runs whose confirmation reminders are not saved", async () => {
    fetchWith(respond(200, {}));
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Move to…" }));
    fireEvent.click(await screen.findByRole("textbox", { name: "Move Rae Served to" }));
    expect(await screen.findByText("Robotics Spring")).toBeInTheDocument();
    expect(screen.queryByText("Robotics Unreminded")).not.toBeInTheDocument();
  });

  it.each([
    [409, "This place changed meanwhile. Reload and try again."],
    [403, "You are not reservation staff on this run."],
  ])("shows the route's %i refusal text and reloads the roster", async (status, text) => {
    fetchWith(respond(status, { error: text }));
    const reload = renderTab();
    await pickSpring();
    fireEvent.click(screen.getByRole("button", { name: "Move" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(text) })));
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it("returns focus to Move to… on Cancel", async () => {
    fetchWith(respond(200, {}));
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Move to…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Move to…" })).toHaveFocus());
  });
});
