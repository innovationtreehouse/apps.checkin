type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { mockHeldSave, pastFadeOut, tryToDismiss } from "@/test-helpers/heldSave";
import { renderWithProviders, resetRtl, resolvedParams, setSession } from "@/test-helpers/rtl";
import ProgramDetailsPage from "../page";

const alice = { personId: 101, status: "ACTIVE", pendingSince: null, person: { name: "Alice Kid", email: "alice@example.com", householdId: 7 } };
const program = {
  id: 1, name: "Robotics Club", startAt: "2026-01-10T00:00:00.000Z", endAt: "2026-05-10T00:00:00.000Z", leadMentorId: 5,
  phase: "RUNNING", enrollmentStatus: "OPEN", minAge: null, maxAge: null, maxParticipants: 20, orgMemberOnly: false,
  previousRunId: null, previousRun: null, nextRun: null, ongoing: false, reservationsEnabled: false, confirmationDeadline: null,
  confirmationReminderDays: [], remindersSaved: false, volunteers: [], events: [], leadMentor: null,
  orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyProductId: null, shopifyVariantId: "v1",
};

let participants: unknown[];

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
  setSession({ id: 1, isBoardMember: true });
  participants = [alice];
});

const openRemoveDialog = async () => {
  const save = mockHeldSave({ "/api/programs/1": () => ({ ...program, participants }) });
  renderWithProviders(<ProgramDetailsPage params={resolvedParams({ id: "1" })} />);
  fireEvent.click(await screen.findByRole("tab", { name: "Roster" }));
  fireEvent.click(await screen.findByRole("button", { name: "Actions for Alice Kid" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  const dialog = await screen.findByRole("dialog");
  return { ...save, dialog };
};

const openAndWithdraw = async () => {
  const { dialog, ...save } = await openRemoveDialog();
  fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Moved away" } });
  const withdraw = within(dialog).getByRole("button", { name: "Withdrew: keep history" });
  fireEvent.click(withdraw);
  return { ...save, withdraw };
};

describe("program roster: the Remove Participant dialog", () => {
  it("sends one removal however often it is pressed and can't be dismissed while it saves, then closes on success", async () => {
    const { writes, answer, withdraw } = await openAndWithdraw();
    fireEvent.click(withdraw);
    fireEvent.click(screen.getByRole("button", { name: "Never took part: remove" }));
    await tryToDismiss();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(writes.map((w) => JSON.parse(w))).toEqual([{ personId: 101, mode: "withdraw", reason: "Moved away" }]);

    await answer(200, { success: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it.each([
    { how: "a refusal", status: 403 as const, message: "Not allowed." },
    { how: "a 409 whose place can still be removed", status: 409 as const, message: "Try again." },
    { how: "a network failure", status: "offline" as const, message: "Couldn't reach the server. Check your connection and try again." },
  ])("stays open with its text after $how", async ({ status, message }) => {
    const { answer } = await openAndWithdraw();
    await answer(status, { error: message });
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message })));
    await pastFadeOut();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("textbox")).toHaveValue("Moved away");
    expect(within(dialog).getByRole("button", { name: "Withdrew: keep history" })).toBeEnabled();
  });

  it.each([
    { now: "left the roster", reread: [] },
    { now: "become reserved, which offers no Remove", reread: [{ ...alice, status: "RESERVED" }] },
  ])("closes after a 409 when the place has $now", async ({ reread }) => {
    const { answer } = await openAndWithdraw();
    participants = reread;
    await answer(409, { error: "This place is reserved." });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "This place is reserved." }));
  });

  it("allows a reason at the limit after trimming and refuses one over it, without cutting the text", async () => {
    const { dialog } = await openRemoveDialog();
    const box = within(dialog).getByRole("textbox");
    const buttons = ["Never took part: remove", "Withdrew: keep history"].map((name) => within(dialog).getByRole("button", { name }));
    const error = "The reason must be 2,000 characters or fewer.";

    fireEvent.change(box, { target: { value: `  ${"a".repeat(2000)}  ` } });
    expect(within(dialog).queryByText(error)).not.toBeInTheDocument();
    expect(within(dialog).getByText("2,000 of 2,000 characters")).toBeInTheDocument();
    buttons.forEach((button) => expect(button).toBeEnabled());

    fireEvent.change(box, { target: { value: "a".repeat(2001) } });
    expect(within(dialog).getByText(error)).toBeInTheDocument();
    expect(box).toHaveValue("a".repeat(2001));
    expect(box).not.toHaveAttribute("maxlength");
    buttons.forEach((button) => expect(button).toBeDisabled());
  });
});
