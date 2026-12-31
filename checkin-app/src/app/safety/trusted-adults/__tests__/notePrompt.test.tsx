type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { ModalsProvider } from "@mantine/modals";
import { mockHeldSave, pastFadeOut, tryToDismiss } from "@/test-helpers/heldSave";
import { renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";
import AdminTrustedAdultsPage from "../page";

const review = (over: Record<string, unknown>) => ({
  id: 9, kind: "SELF_DISCLOSED", status: "PENDING_BOARD_REVIEW", decision: null, decisionNote: null, sharedNote: null,
  effectiveFrom: null, reviewBy: null, proposedName: null, proposedPhone: null, proposedEmail: null, proposedContext: null,
  familyReply: null, createdAt: "2026-01-01T00:00:00.000Z", ...over,
});
const queueOf = (over: Record<string, unknown>) => [{
  id: 1, trustedAdultName: "Gary Guardian", trustedAdultPhone: null, trustedAdultEmail: null, familyContext: "Family friend.",
  createdAt: "2026-01-01T00:00:00.000Z", household: { id: 5, name: "Guardian House", householdMembers: [] }, trustedAdultPerson: null,
  reviews: [review(over)],
}];

let queue: unknown[];

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
  setSession({ id: 1, isBoardMember: true, householdId: 1 });
});

describe.each([
  { button: "Request info", over: {}, sent: { reviewId: 9, decision: "REQUEST_INFO", note: "Which days?" } },
  { button: "Reset", over: { status: "DENIED" }, sent: { reviewId: 9, action: "reset", reason: "Which days?" } },
])("trusted adults: the $button dialog", ({ button, over, sent }) => {
  const openAndSubmit = async () => {
    queue = queueOf(over);
    const save = mockHeldSave({
      "/api/safety/trusted-adults/conflicts": () => ({ conflicts: [{ trustedAdultId: 1, conflict: false }] }),
      "/api/safety/trusted-adults": () => ({ trustedAdults: queue }),
    });
    renderWithProviders(<ModalsProvider><AdminTrustedAdultsPage /></ModalsProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: button })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: button }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Which days?" } });
    const submit = within(dialog).getByRole("button", { name: "Submit" });
    fireEvent.click(submit);
    return { ...save, submit };
  };

  it("sends a double press once and can't be dismissed while it saves, then closes on success", async () => {
    const { writes, answer, submit } = await openAndSubmit();
    fireEvent.click(submit);
    await tryToDismiss();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(writes.map((w) => JSON.parse(w))).toEqual([sent]);

    await answer(200, { status: "PENDING_SUBJECT_ACTION" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it.each([
    { how: "a refusal", status: 403 as const, message: "Not allowed." },
    { how: "a 409 whose review is still listed with the same status", status: 409 as const, message: "Try again." },
    { how: "a network failure", status: "offline" as const, message: "Couldn't reach the server. Check your connection and try again." },
  ])("stays open with its text after $how", async ({ status, message }) => {
    const { answer } = await openAndSubmit();
    await answer(status, { error: message });
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message })));
    await pastFadeOut();
    expect(within(screen.getByRole("dialog")).getByRole("textbox")).toHaveValue("Which days?");
    expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled();
  });

  it("closes after a 409 when the review is still listed with another status", async () => {
    const { answer } = await openAndSubmit();
    queue = queueOf({ status: "EXPIRED" });
    await answer(409, { error: "Already settled." });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("Guardian House")).toBeInTheDocument();
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Already settled." }));
  });

  it("closes after a 409 when the review has left the queue", async () => {
    const { answer } = await openAndSubmit();
    queue = [];
    await answer(409, { error: "Already settled." });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Already settled." }));
  });
});
