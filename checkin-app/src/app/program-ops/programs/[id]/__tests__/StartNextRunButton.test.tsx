// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { YEAR_FROM_THE_BOARD } from "@/lib/programs/rules/programEdit";
import { PRICE_INVALID, PROGRAM_PRICE_REQUIRED } from "@/lib/programs/rules/programPrice";
import { renderWithProviders, mockFetchJson, resetRtl, router } from "@/test-helpers/rtl";
import type { ProgramDetail } from "../page";
import { StartNextRunButton } from "../StartNextRunButton";

const MEMBER = /^Treehouse Member price/;
const FULL = /^Full price/;

beforeEach(() => resetRtl());

/** Opens the form and returns a reader of the next-run requests sent so far. */
async function openForm(orgMemberOnly = false, isBoardMember = true) {
  const fetchMock = mockFetchJson({
    "/api/programs/5/next-run": { programId: 6, notice: null },
    "/api/settings/membership": { settings: { BoardSettings: { orgMembershipYearBoundary: "2000-09-01T00:00:00.000Z" } } },
  });
  renderWithProviders(<StartNextRunButton program={{ id: 5, name: "Robotics", orgMemberOnly } as ProgramDetail} isBoardMember={isBoardMember} />);
  fireEvent.click(screen.getByRole("button", { name: "Start next run" }));
  await screen.findByLabelText(MEMBER);
  return () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/next-run"));
}
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const create = () => fireEvent.click(screen.getByRole("button", { name: "Create next run" }));

describe("StartNextRunButton prices", () => {
  it.each([
    ["negative member", "-5", "50", MEMBER, FULL],
    ["negative full", "40", "-0.01", FULL, MEMBER],
    ["text member", "abc", "50", MEMBER, FULL],
  ])("names a %s price on its own field and sends nothing", async (_label, member, full, wrong, right) => {
    const sent = await openForm();
    type(MEMBER, member);
    type(FULL, full);
    expect(screen.getByLabelText(wrong)).toHaveAccessibleDescription(PRICE_INVALID);
    expect(screen.getByLabelText(right)).not.toHaveAccessibleDescription();
    create();
    expect(sent()).toHaveLength(0);
  });

  it("names a blank price once Create is pressed, and sends nothing", async () => {
    const sent = await openForm();
    type(MEMBER, "40");
    expect(screen.queryByText(PROGRAM_PRICE_REQUIRED)).not.toBeInTheDocument();
    create();
    expect(screen.getByLabelText(FULL)).toHaveAccessibleDescription(PROGRAM_PRICE_REQUIRED);
    expect(sent()).toHaveLength(0);
  });

  it("sends a members-only run with only its member price, $0 included", async () => {
    const sent = await openForm(true);
    type(MEMBER, "0");
    create();
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/program-ops/programs/6"));
    expect(JSON.parse(String(sent()[0][1]?.body))).toMatchObject({ free: false, orgMemberPrice: "0", nonOrgMemberPrice: null });
  });

  it("ignores a bad price once Free is ticked", async () => {
    const sent = await openForm();
    type(MEMBER, "-5");
    fireEvent.click(screen.getByLabelText("Free"));
    create();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(JSON.parse(String(sent()[0][1]?.body))).toMatchObject({ free: true, orgMemberPrice: null, nonOrgMemberPrice: null });
  });
});

describe("StartNextRunButton name and membership year", () => {
  it("names a blank name on its box and sends nothing", async () => {
    const sent = await openForm();
    fireEvent.click(screen.getByLabelText("Free"));
    type(/^Name/, "  ");
    expect(screen.getByLabelText(/^Name/)).toHaveAccessibleDescription("Program name is required");
    create();
    expect(sent()).toHaveLength(0);
  });

  it.each([
    ["a Board member for the year", true, "These dates cross the membership year boundary. Choose the membership year from the budget approval: 2025-2026 or 2026-2027."],
    ["anyone else to go to the Board", false, YEAR_FROM_THE_BOARD],
  ])("asks %s when the dates cross, and sends nothing", async (_label, isBoardMember, message) => {
    const sent = await openForm(false, isBoardMember);
    fireEvent.click(screen.getByLabelText("Free"));
    type(/^Start date/, "2026-06-01");
    type(/^End date/, "2026-10-01");
    expect(await screen.findByText(message)).toBeInTheDocument();
    create();
    expect(sent()).toHaveLength(0);
  });

  it("asks to check the dates instead of listing years for a half-typed start year", async () => {
    const sent = await openForm();
    fireEvent.click(screen.getByLabelText("Free"));
    type(/^Start date/, "0002-01-10");
    type(/^End date/, "2026-06-15");
    expect(await screen.findByText("These dates cover more than 5 membership years. Check the dates.")).toBeInTheDocument();
    expect(screen.queryByText(/2025-2026/)).not.toBeInTheDocument();
    create();
    expect(sent()).toHaveLength(0);
  });
});
