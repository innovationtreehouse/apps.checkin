type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { mockHeldSave, pastFadeOut, tryToDismiss } from "@/test-helpers/heldSave";
import { renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";
import PaymentProblemsPage from "../page";

const problem = {
    id: 1, kind: "CHARGEBACK", severity: "WARN", status: "OPEN", shopifyOrderId: null, processId: null,
    programId: null, personId: null, detectedAt: "2026-07-15T09:00:00.000Z", familyName: "Rivera", familyEmail: null,
    programName: null, detail: null, live: null,
};

let rows: unknown[];

beforeEach(() => {
    resetRtl();
    (notifications.show as jest.Mock).mockClear();
    setSession({ id: 1, isBoardMember: true });
    rows = [problem];
});

describe.each([
    { button: "Mark as handled", action: "resolve" },
    { button: "Record dispute won", action: "dispute_won" },
])("finance-ops/payments: the $button dialog", ({ button, action }) => {
    const openAndConfirm = async () => {
        const save = mockHeldSave({ "/api/finance-ops/payments": () => rows });
        renderWithProviders(<PaymentProblemsPage />);
        fireEvent.click(await screen.findByRole("button", { name: button }));
        const dialog = await screen.findByRole("dialog");
        fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Bank letter" } });
        const confirm = within(dialog).getByRole("button", { name: button });
        fireEvent.click(confirm);
        return { ...save, confirm };
    };

    it("sends a double press once and can't be dismissed while it saves, then closes on success", async () => {
        const { writes, answer, confirm } = await openAndConfirm();
        fireEvent.click(confirm);
        await tryToDismiss();
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
        expect(writes.map((w) => JSON.parse(w))).toEqual([{ action, note: "Bank letter" }]);

        await answer(200, { success: true });
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it.each([
        { how: "a refusal", status: 403 as const, message: "Not allowed." },
        { how: "a 409 whose problem is still listed", status: 409 as const, message: "Try again." },
        { how: "a network failure", status: "offline" as const, message: "Couldn't reach the server. Check your connection and try again." },
    ])("stays open with its text after $how", async ({ status, message }) => {
        const { answer } = await openAndConfirm();
        await answer(status, { error: message });
        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message })));
        await pastFadeOut();
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByRole("textbox")).toHaveValue("Bank letter");
        expect(within(dialog).getByRole("button", { name: button })).toBeEnabled();
    });

    it("closes after a 409 when the problem has left the list", async () => {
        const { answer } = await openAndConfirm();
        rows = [];
        await answer(409, { error: "Already handled." });
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Already handled." }));
    });
});
