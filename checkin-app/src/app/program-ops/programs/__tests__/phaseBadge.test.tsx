jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { screen } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl, resolvedParams, setSession } from "@/test-helpers/rtl";
import { PHASE_BADGE } from "@/lib/programs/phaseBadge";
import AdminProgramsIndex from "../page";
import ProgramDetailsPage from "../[id]/page";

const program = {
  id: 1, name: "Robotics Club", startAt: "2026-01-10T00:00:00.000Z", endAt: "2026-05-10T00:00:00.000Z",
  leadMentorId: 5, enrollmentStatus: "OPEN", orgMemberPriceCents: null, nonOrgMemberPriceCents: null,
  previousRun: null, nextRun: null, confirmationReminderDays: [], participants: [], volunteers: [], events: [],
  leadMentor: { name: "Mandy Mentor", email: "mandy@example.com" },
};

beforeEach(() => resetRtl());

async function badgeColor(label: string) {
  return (await screen.findByText(label, { selector: ".mantine-Badge-label" })).closest<HTMLElement>(".mantine-Badge-root")!.style.getPropertyValue("--badge-color");
}

it.each(Object.entries(PHASE_BADGE))("shows %s the same on the list and the program page", async (phase, { label }) => {
  setSession({ id: 1, isSysadmin: true });
  mockFetchJson({ "/api/programs": [{ ...program, phase }] });
  const list = renderWithProviders(<AdminProgramsIndex />);
  const onList = await badgeColor(label);
  list.unmount();

  mockFetchJson({ "/api/programs/1": { ...program, phase } });
  renderWithProviders(<ProgramDetailsPage params={resolvedParams({ id: "1" })} />);
  expect(onList).toContain("--mantine-color-");
  expect(await badgeColor(label)).toBe(onList);
});
