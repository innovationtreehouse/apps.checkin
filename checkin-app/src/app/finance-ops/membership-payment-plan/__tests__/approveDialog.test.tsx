type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { mockHeldSave, pastFadeOut, tryToDismiss } from "@/test-helpers/heldSave";
import { readsOf } from "@/test-helpers/loadReads";
import { renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";
import MembershipPaymentPlansPage from "../page";

const LIST = "/api/finance-ops/membership-payment-plans";
const request = {
  id: 1, stageEnteredAt: "2026-01-15T00:00:00.000Z", scholarshipRequestKind: null, paymentPlanYear: 2026,
  orgMembership: { isVolunteerFamily: false, household: { id: 1, name: "Smith Family", householdMembers: [] } },
};

let requests: unknown[];

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
  setSession({ id: 1, isFinance: true });
  requests = [request];
});

const reads = () => readsOf(global.fetch as unknown as jest.Mock, LIST);

const openAndApprove = async () => {
  const save = mockHeldSave({ [LIST]: () => ({ OrgMembershipProcess: requests, BoardSettings: null }) });
  renderWithProviders(<MembershipPaymentPlansPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Approve & Activate" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Hardship" } });
  const approve = within(dialog).getByRole("button", { name: "Approve & Activate" });
  fireEvent.click(approve);
  return { ...save, approve };
};

describe("finance-ops/membership-payment-plan: the approve dialog", () => {
  it("sends a double press once and can't be dismissed while it saves, then closes on success after one reread", async () => {
    const { writes, answer, approve } = await openAndApprove();
    fireEvent.click(approve);
    await tryToDismiss();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(writes.map((w) => JSON.parse(w))).toEqual([{ processId: 1, reason: "Hardship" }]);

    await answer(200, { success: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(reads()).toHaveLength(2);
  });

  it.each([
    { how: "a refusal", status: 403 as const, message: "Not allowed.", listReads: 1 },
    { how: "a 409 whose request is still listed", status: 409 as const, message: "Try again.", listReads: 2 },
    { how: "a network failure", status: "offline" as const, message: "Couldn't reach the server. Check your connection and try again.", listReads: 1 },
  ])("stays open with its text after $how", async ({ status, message, listReads }) => {
    const { answer } = await openAndApprove();
    await answer(status, { error: message });
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message })));
    await pastFadeOut();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("textbox")).toHaveValue("Hardship");
    expect(within(dialog).getByRole("button", { name: "Approve & Activate" })).toBeEnabled();
    expect(reads()).toHaveLength(listReads);
  });

  it("closes after a 409 when the request has left the list", async () => {
    const { answer } = await openAndApprove();
    requests = [];
    await answer(409, { error: "Already decided." });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Already decided." }));
  });
});
