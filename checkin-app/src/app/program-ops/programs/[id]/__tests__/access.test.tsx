jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { act, fireEvent, screen } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl, resolvedParams, router, setPathname, setSession } from "@/test-helpers/rtl";
import ProgramOpsLayout from "../../../layout";
import ProgramDetailsPage from "../page";

const FORBIDDEN = "Forbidden: Not authorized to manage this program.";
const ALL_TABS = ["General", "Roster", "Reservations", "Events"];

const program = {
  id: 1,
  name: "Robotics Club",
  startAt: "2026-01-10T00:00:00.000Z",
  endAt: "2026-05-10T00:00:00.000Z",
  leadMentorId: 5,
  phase: "RUNNING",
  enrollmentStatus: "OPEN",
  orgMemberPriceCents: null,
  nonOrgMemberPriceCents: null,
  previousRun: null,
  nextRun: null,
  confirmationReminderDays: [],
  participants: [],
  volunteers: [],
  events: [],
  leadMentor: { name: "Mandy Mentor", email: "mandy@example.com" },
  viewerAdministers: false,
};

function openAs(user: Record<string, unknown> | null, answer: Record<string, unknown> = program) {
  setSession(user);
  const fetchMock = mockFetchJson({ "/api/programs/1": answer });
  renderWithProviders(
    <ProgramOpsLayout>
      <ProgramDetailsPage params={resolvedParams({ id: "1" })} />
    </ProgramOpsLayout>,
  );
  return fetchMock;
}

beforeEach(() => {
  resetRtl();
  setPathname("/program-ops/programs/1");
});

describe("who may open a program's page", () => {
  it.each([
    ["an administrator", { id: 7 }, { ...program, viewerAdministers: true }, ["Roster", "Reservations"]],
    ["the leader", { id: 5 }, program, ALL_TABS],
    ["Finance", { id: 8, isFinance: true }, program, ["Roster"]],
    ["the Board", { id: 9, isBoardMember: true }, program, ALL_TABS],
  ])("opens for %s with their own tabs", async (_who, user, answer, tabs) => {
    openAs(user, answer);
    expect(await screen.findByRole("heading", { name: "Robotics Club", level: 1 })).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(tabs);
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([
    ["a stranger", { id: 42 }],
    ["the leader of a different program", { id: 43, programsLed: [2] }],
    // The server answers `viewerAdministers` for the program asked about.
    ["an administrator of a different program", { id: 44 }],
  ])("refuses %s, showing nothing of the program", async (_who, user) => {
    const fetchMock = openAs(user);
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(await screen.findByText(FORBIDDEN)).toBeInTheDocument();
    expect(screen.queryByText("Robotics Club")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/programs/1"]);
  });

  it("sends a signed-out visitor home without asking for the program", async () => {
    const fetchMock = openAs(null);
    await act(async () => {});
    expect(router.push).toHaveBeenCalledWith("/");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the roster an administrator receives", () => {
  // What the server's administrator view leaves of each row: household leads keep their contact details, nobody else does.
  const household = {
    householdMembers: [{ id: 90, name: "Pat Parent", email: "pat@example.com" }],
    emergencyContacts: [{ id: 70, householdId: 20 }],
  };
  const stripped = {
    ...program,
    viewerAdministers: true,
    participants: [
      { personId: 11, status: "ACTIVE", person: { id: 11, name: "Alice Kid", householdId: 20, household } },
      { personId: 12, status: "PENDING", person: { id: 12, name: "Charlie Kid", householdId: 20, household } },
    ],
    volunteers: [{ personId: 21, person: { id: 21, name: "Vera Volunteer" } }],
  };
  const full = { ...stripped, volunteers: [{ personId: 21, isCore: true, person: { id: 21, name: "Vera Volunteer", email: "vera@example.com" } }] };

  it("leaves out the details the response withholds", async () => {
    openAs({ id: 7 }, stripped);
    expect(await screen.findByText("Alice Kid")).toBeInTheDocument();
    expect(screen.getByText(/Pat Parent - pat@example.com/)).toBeInTheDocument();
    expect(screen.getByText("Vera Volunteer")).toHaveTextContent(/^Vera Volunteer$/);
    expect(screen.queryByText(/undefined|Emergency Contact|Core Volunteer|Pending Since|Email:/)).not.toBeInTheDocument();
  });

  it("offers no volunteer change and no removal, which the server refuses an administrator", async () => {
    openAs({ id: 7 }, stripped);
    await screen.findByText("Vera Volunteer");
    expect(screen.queryByLabelText("Assign Volunteer")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
  });

  it("shows Finance who is core, with nothing to change it", async () => {
    openAs({ id: 8, isFinance: true }, full);
    expect(await screen.findByText("Core Volunteer")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("keeps the volunteer controls for the leader", async () => {
    openAs({ id: 5 }, full);
    fireEvent.click(await screen.findByRole("tab", { name: "Roster" }));
    expect(await screen.findByLabelText("Assign Volunteer")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Core Volunteer" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });
});
