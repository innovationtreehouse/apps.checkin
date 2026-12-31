jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { fireEvent, screen } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl, resolvedParams, router, setSession } from "@/test-helpers/rtl";
import ProgramDetailsPage from "../page";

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
};

const OPS_LIST = "/program-ops/programs";
const PUBLIC_LIST = "/programs";

async function pressBack(user: Record<string, unknown>, routes: Record<string, unknown>, label: string) {
  setSession(user);
  mockFetchJson(routes);
  renderWithProviders(<ProgramDetailsPage params={resolvedParams({ id: "1" })} />);
  fireEvent.click(await screen.findByRole("button", { name: label }));
}

beforeEach(() => resetRtl());

it.each([
  ["a sysadmin", { id: 1, isSysadmin: true }, OPS_LIST],
  ["a Board member", { id: 9, isBoardMember: true }, OPS_LIST],
  ["the program's leader", { id: 5 }, PUBLIC_LIST],
  ["Finance", { id: 8, isFinance: true }, PUBLIC_LIST],
])("sends %s back to a list they can open", async (_who, user, list) => {
  await pressBack(user, { "/api/programs/1": program }, "← Back to Programs");
  expect(router.push.mock.calls).toEqual([[list]]);
});

it("sends someone with no role from the Forbidden card to the public list", async () => {
  await pressBack({ id: 42 }, { "/api/programs/1": program }, "Back");
  expect(screen.getByText("Forbidden: Not authorized to manage this program.")).toBeInTheDocument();
  expect(router.push.mock.calls).toEqual([[PUBLIC_LIST]]);
});

it.each([
  ["someone with no role", { id: 42 }, PUBLIC_LIST],
  ["a Board member", { id: 9, isBoardMember: true }, OPS_LIST],
])("sends %s from the not-found card to a list they can open", async (_who, user, list) => {
  await pressBack(user, {}, "Back");
  expect(screen.getByText("Program not found.")).toBeInTheDocument();
  expect(router.push.mock.calls).toEqual([[list]]);
});
