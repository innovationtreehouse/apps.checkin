jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { act, screen } from "@testing-library/react";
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
