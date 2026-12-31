type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { mockHeldSave, pastFadeOut } from "@/test-helpers/heldSave";
import { renderWithProviders, resetRtl, resolvedParams, setSession } from "@/test-helpers/rtl";
import ProgramDetailsPage from "../page";

const LEADER_ID = 5;
const active = { personId: 101, status: "ACTIVE", pendingSince: null, person: { name: "Alice Kid", email: "alice@example.com", householdId: 7 } };
const pending = { ...active, status: "PENDING", pendingSince: "2026-01-06T00:00:00.000Z" };
const program = {
  id: 1, name: "Robotics Club", startAt: "2026-01-10T00:00:00.000Z", endAt: "2026-05-10T00:00:00.000Z", leadMentorId: LEADER_ID,
  phase: "RUNNING", enrollmentStatus: "OPEN", minAge: null, maxAge: null, maxParticipants: 20, orgMemberOnly: false,
  previousRunId: null, previousRun: null, nextRun: null, ongoing: false, reservationsEnabled: false, confirmationDeadline: null,
  confirmationReminderDays: [], remindersSaved: false, volunteers: [], events: [], leadMentor: null,
  orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyProductId: null, shopifyVariantId: "v1",
};
const REASON_REQUIRED = "A written reason is required to remove this place.";
const BOARD_ONLY = "Only the Board removes this place.";

let participants: unknown[];
let rosterReads: number;

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
  rosterReads = 0;
});

const openRemove = async (row: unknown) => {
  participants = [row];
  const save = mockHeldSave({ "/api/programs/1": () => { rosterReads++; return { ...program, participants }; } });
  renderWithProviders(<ProgramDetailsPage params={resolvedParams({ id: "1" })} />);
  fireEvent.click(await screen.findByRole("tab", { name: "Roster" }));
  fireEvent.click(await screen.findByRole("button", { name: "Actions for Alice Kid" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  return { ...save, dialog: await screen.findByRole("dialog") };
};
const press = (dialog: HTMLElement, name: string) => fireEvent.click(within(dialog).getByRole("button", { name }));
const expectRefusalShown = (message: string) =>
  waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message })));

describe("program roster: a refused removal rereads the row its dialog is about", () => {
  it("asks a Board member for the reason once the pending place is active, and sends it", async () => {
    setSession({ id: 1, isBoardMember: true });
    const { writes, answer, dialog } = await openRemove(pending);
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
    press(dialog, "Withdrew: keep history");
    participants = [active];
    await answer(400, { error: REASON_REQUIRED });
    await expectRefusalShown(REASON_REQUIRED);

    const reason = await within(dialog).findByRole("textbox");
    expect(within(dialog).getByRole("button", { name: "Withdrew: keep history" })).toBeDisabled();
    fireEvent.change(reason, { target: { value: "Moved away" } });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Withdrew: keep history" })).toBeEnabled());
    press(dialog, "Withdrew: keep history");
    expect(writes.map((w) => JSON.parse(w))).toEqual([
      { personId: 101, mode: "withdraw" },
      { personId: 101, mode: "withdraw", reason: "Moved away" },
    ]);

    await answer(200, { success: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it.each([
    { who: "the program's leader", user: { id: LEADER_ID } },
    { who: "a sysadmin who is not on the Board", user: { id: 1, isSysadmin: true } },
  ])("closes for $who once the pending place is active on a priced program", async ({ user }) => {
    setSession(user);
    const { answer, dialog } = await openRemove(pending);
    press(dialog, "Never took part: remove");
    participants = [active];
    await answer(403, { error: BOARD_ONLY });
    await expectRefusalShown(BOARD_ONLY);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it.each([
    { status: 400, message: REASON_REQUIRED },
    { status: 403, message: BOARD_ONLY },
  ])("stays open with its text after a $status when the row has not changed", async ({ status, message }) => {
    setSession({ id: 1, isBoardMember: true });
    const { answer, dialog } = await openRemove(active);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Moved away" } });
    press(dialog, "Withdrew: keep history");
    const readsBefore = rosterReads;
    await answer(status, { error: message });
    await expectRefusalShown(message);
    await waitFor(() => expect(rosterReads).toBeGreaterThan(readsBefore));
    await pastFadeOut();
    expect(within(screen.getByRole("dialog")).getByRole("textbox")).toHaveValue("Moved away");
    expect(within(dialog).getByRole("button", { name: "Withdrew: keep history" })).toBeEnabled();
  });
});
