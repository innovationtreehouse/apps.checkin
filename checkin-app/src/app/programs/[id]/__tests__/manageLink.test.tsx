jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { screen } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl, resolvedParams, setSession } from "@/test-helpers/rtl";
import ProgramEnrollmentPage from "../page";

const program = {
  id: 10,
  name: "Robotics Club",
  startAt: "2026-01-10T00:00:00.000Z",
  endAt: "2026-05-10T00:00:00.000Z",
  leadMentorId: 5,
  phase: "UPCOMING",
  enrollmentStatus: "OPEN",
  enrollmentClosedBy: null,
  maxParticipants: null,
  minAge: null,
  maxAge: null,
  orgMemberPriceCents: null,
  nonOrgMemberPriceCents: null,
  shopifyVariantId: null,
  orgMemberOnly: false,
};

beforeEach(() => resetRtl());

it.each([
  ["shows an administrator", { id: 7 }, true, 1],
  ["shows Finance", { id: 8, isFinance: true }, false, 1],
  ["hides from a stranger", { id: 42 }, false, 0],
  ["hides from a signed-out visitor", null, false, 0],
])("%s the Manage Program button", async (_who, user, viewerAdministers, buttons) => {
  setSession(user);
  mockFetchJson({ "/api/programs/10": { ...program, viewerAdministers } });
  renderWithProviders(<ProgramEnrollmentPage params={resolvedParams({ id: "10" })} />);
  await screen.findByRole("heading", { name: "Robotics Club", level: 1 });
  expect(screen.queryAllByRole("button", { name: "Manage Program" })).toHaveLength(buttons);
});
