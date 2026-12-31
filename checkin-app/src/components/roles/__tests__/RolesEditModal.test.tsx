jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
jest.mock("@mantine/modals", () => ({ modals: { openConfirmModal: jest.fn() } }));

import { useState } from "react";
import { screen, fireEvent, waitFor, act } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { modals } from "@mantine/modals";
import { renderWithProviders, resetRtl } from "@/test-helpers/rtl";
import { RolesEditModal, type RolesEditTarget } from "../RolesEditModal";

beforeEach(() => {
    resetRtl();
    (notifications.show as jest.Mock).mockClear();
    (modals.openConfirmModal as jest.Mock).mockClear();
});

// Jane: keyholder only. Bob: board member only. Distinct active-role sets so
// the switch-state assertions can't cross-match.
const jane: RolesEditTarget = {
    id: 1, name: "Jane Doe", email: "jane@example.com",
    isSysadmin: false, isBoardMember: false, isKeyholder: true, isBackgroundCheckReviewer: false, isOperations: false,
};
const bob: RolesEditTarget = {
    id: 2, name: "Bob Board", email: "bob@example.com",
    isSysadmin: false, isBoardMember: true, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false,
};
const stagingTarget: RolesEditTarget = {
    id: 3, name: "Staging Candidate", email: "candidate@example.com",
    isSysadmin: false, isBoardMember: false, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false,
    canAccessStaging: false,
};

describe("RolesEditModal", () => {
    it("is closed (nothing rendered) when target is null", () => {
        renderWithProviders(<RolesEditModal target={null} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);
        expect(screen.queryByText(/Edit Roles/)).not.toBeInTheDocument();
    });

    it("renders five switches reflecting the target's current flags", () => {
        renderWithProviders(<RolesEditModal target={jane} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);

        expect(screen.getByLabelText("Sysadmin")).not.toBeChecked();
        expect(screen.getByLabelText("Board")).not.toBeChecked();
        expect(screen.getByLabelText("Keyholder")).toBeChecked();
        expect(screen.getByLabelText("BG Reviewer")).not.toBeChecked();
        expect(screen.getByLabelText("Operations")).not.toBeChecked();
    });

    it("re-seeds the switches when a different target is opened", () => {
        function Harness() {
            const [target, setTarget] = useState<RolesEditTarget>(jane);
            return (
                <>
                    <button onClick={() => setTarget(bob)}>Switch to Bob</button>
                    <RolesEditModal target={target} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />
                </>
            );
        }
        renderWithProviders(<Harness />);
        expect(screen.getByLabelText("Keyholder")).toBeChecked();

        fireEvent.click(screen.getByText("Switch to Bob"));

        expect(screen.getByLabelText("Keyholder")).not.toBeChecked();
        expect(screen.getByLabelText("Board")).toBeChecked();
    });

    it("board actor: may remove Board and Sysadmin while another board member remains", () => {
        renderWithProviders(<RolesEditModal target={bob} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);

        expect(screen.getByLabelText("Board")).toBeEnabled();
        expect(screen.getByLabelText("Sysadmin")).toBeEnabled();
    });

    it("sysadmin-only actor: Board switch is disabled only when currently on", () => {
        const signedJane = { ...jane, isKeyVolunteer: true, kvaSignedCurrent: true };
        const { unmount } = renderWithProviders(
            <RolesEditModal target={signedJane} me={{ isSysadmin: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />,
        );
        // Jane: board off -> enabled (sysadmin-only may grant it).
        expect(screen.getByLabelText("Board")).toBeEnabled();
        unmount();

        renderWithProviders(
            <RolesEditModal target={bob} me={{ isSysadmin: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />,
        );
        // Bob: board on -> disabled (sysadmin-only may never remove it).
        expect(screen.getByLabelText("Board")).toBeDisabled();
    });

    it("gated roles grant only to a Key Volunteer signed at the current version", () => {
        const { unmount } = renderWithProviders(<RolesEditModal target={jane} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);
        // Not a Key Volunteer: Board, BG reviewer and Finance can't be granted; Keyholder can.
        expect(screen.getByLabelText("Board")).toBeDisabled();
        expect(screen.getByLabelText("BG Reviewer")).toBeDisabled();
        expect(screen.getByLabelText("Finance")).toBeDisabled();
        expect(screen.getByLabelText("Keyholder")).toBeEnabled();
        unmount();

        renderWithProviders(
            <RolesEditModal target={{ ...jane, isKeyVolunteer: true, kvaSignedCurrent: false }} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />,
        );
        expect(screen.getByLabelText("Board")).toBeDisabled();
        expect(screen.getByText("Has not signed the current agreement")).toBeInTheDocument();
    });

    it("Key Volunteer: board-only, and not removable while a gated role is on", () => {
        const kv = { ...jane, isBackgroundCheckReviewer: true, isKeyVolunteer: true, kvaSignedCurrent: true, kvaSignedAt: "2026-10-01T12:00:00.000Z" };
        const { unmount } = renderWithProviders(<RolesEditModal target={kv} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);
        // BG reviewer is on, so Key Volunteer can't be switched off until it is; her Keyholder role doesn't block it.
        expect(screen.getByLabelText("Key Volunteer")).toBeDisabled();
        fireEvent.click(screen.getByLabelText("BG Reviewer"));
        expect(screen.getByLabelText("Key Volunteer")).toBeEnabled();
        expect(screen.getByLabelText("Board")).toBeEnabled();
        unmount();

        const { unmount: unmount2 } = renderWithProviders(<RolesEditModal target={stagingTarget} me={{ isSysadmin: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);
        expect(screen.getByLabelText("Key Volunteer")).toBeDisabled();
        unmount2();

        // A sysadmin manages Key Volunteers while no board member exists.
        renderWithProviders(<RolesEditModal target={stagingTarget} me={{ isSysadmin: true }} boardCount={0} onClose={jest.fn()} onSaved={jest.fn()} />);
        expect(screen.getByLabelText("Key Volunteer")).toBeEnabled();
    });

    const modal = (target: RolesEditTarget, me: { isSysadmin?: boolean; isBoardMember?: boolean }, boardCount = 2) =>
        renderWithProviders(<RolesEditModal target={target} me={me} boardCount={boardCount} onClose={jest.fn()} onSaved={jest.fn()} />);
    const signedKv = { ...stagingTarget, isKeyVolunteer: true, kvaSignedCurrent: true };

    it("the last board member can't be removed, and the switch says so", async () => {
        modal(bob, { isBoardMember: true }, 1);
        expect(screen.getByLabelText("Board")).toBeDisabled();
        fireEvent.mouseEnter(screen.getByLabelText("Board").closest(".mantine-Switch-root")!.parentElement!);
        expect(await screen.findByText("Cannot remove the last board member")).toBeInTheDocument();
    });

    it("a sysadmin with no Board seats the first board member, and grants no gated role unsigned", () => {
        const { unmount } = modal(signedKv, { isSysadmin: true }, 0);
        expect(screen.getByLabelText("Board")).toBeEnabled();
        expect(screen.getByLabelText("Key Volunteer")).toBeEnabled();
        unmount();

        modal(stagingTarget, { isSysadmin: true }, 0);
        expect(screen.getByLabelText("Board")).toBeDisabled();
    });

    it("Key Volunteer can't go in the same save as a new gated role", () => {
        modal(signedKv, { isBoardMember: true });
        fireEvent.click(screen.getByLabelText("Finance"));
        expect(screen.getByLabelText("Key Volunteer")).toBeDisabled();

        // Flipped back, the other order: Key Volunteer off first, so Finance can't be granted.
        fireEvent.click(screen.getByLabelText("Finance"));
        fireEvent.click(screen.getByLabelText("Key Volunteer"));
        expect(screen.getByLabelText("Finance")).toBeDisabled();
        expect(screen.getByLabelText("Keyholder")).toBeEnabled();
        expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    });

    it("a signature that still counts lets Key Volunteer and a gated role be granted in one save", () => {
        modal({ ...signedKv, isKeyVolunteer: false }, { isBoardMember: true });
        expect(screen.getByLabelText("Finance")).toBeDisabled();
        fireEvent.click(screen.getByLabelText("Key Volunteer"));
        expect(screen.getByLabelText("Finance")).toBeEnabled();
    });

    it("a flipped switch can flip back, and Save waits while the combination would be refused", () => {
        modal({ ...signedKv, isFinance: true }, { isBoardMember: true });
        fireEvent.click(screen.getByLabelText("Finance"));
        fireEvent.click(screen.getByLabelText("Key Volunteer"));
        expect(screen.getByLabelText("Finance")).toBeEnabled();

        fireEvent.click(screen.getByLabelText("Finance"));
        expect(screen.getByText("Key Volunteer: Remove Board, BG reviewer and Finance first")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        expect(screen.getByLabelText("Keyholder")).toBeEnabled();

        expect(screen.getByLabelText("Key Volunteer")).toBeEnabled();
        fireEvent.click(screen.getByLabelText("Key Volunteer"));
        expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    });

    it("turns everything off, with one line saying why, for the viewer's own household", () => {
        const kv = { ...stagingTarget, isKeyVolunteer: true, kvaSignedCurrent: false, kvaOpenProcessId: 41 };
        renderWithProviders(<RolesEditModal target={kv} me={{ isBoardMember: true, isSysadmin: true }} boardCount={2} ownHousehold onClose={jest.fn()} onSaved={jest.fn()} />);

        expect(screen.getByText(/You cannot change roles for yourself or anyone in your own household/)).toBeInTheDocument();
        screen.getAllByRole("switch").forEach((s) => expect(s).toBeDisabled());
        expect(screen.getByLabelText(/Staging access/)).toBeDisabled();
        expect(screen.getByRole("button", { name: "Record signed by hand" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    });

    it("a reread of the same person takes the new row and keeps the unsaved flips", () => {
        function Harness() {
            const [target, setTarget] = useState<RolesEditTarget>(stagingTarget);
            return (
                <>
                    <button onClick={() => setTarget({ ...stagingTarget, isOperations: true })}>Reread</button>
                    <RolesEditModal target={target} me={{ isBoardMember: true, isSysadmin: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />
                </>
            );
        }
        renderWithProviders(<Harness />);
        fireEvent.click(screen.getByLabelText("Keyholder"));
        fireEvent.click(screen.getByLabelText(/Staging access/));

        fireEvent.click(screen.getByText("Reread"));

        expect(screen.getByLabelText("Keyholder")).toBeChecked();
        expect(screen.getByLabelText(/Staging access/)).toBeChecked();
        expect(screen.getByLabelText("Operations")).toBeChecked();
    });

    it("records an open agreement as signed by hand", async () => {
        (modals.openConfirmModal as jest.Mock).mockImplementationOnce((opts: { onConfirm: () => void }) => opts.onConfirm());
        const fetchMock = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "{}" }));
        global.fetch = fetchMock as unknown as typeof fetch;
        const onSaved = jest.fn();
        const kv = { ...stagingTarget, isKeyVolunteer: true, kvaSignedCurrent: false, kvaOpenProcessId: 41 };
        renderWithProviders(<RolesEditModal target={kv} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={onSaved} />);

        fireEvent.click(screen.getByRole("button", { name: "Record signed by hand" }));

        await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ kvaSignedCurrent: true, kvaOpenProcessId: null })));
        expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/applications/external", expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ processId: 41, action: "mark-contract" }),
        }));
    });

    it("no-delta Save closes without opening a confirm modal or calling onSaved", () => {
        const onClose = jest.fn();
        const onSaved = jest.fn();
        renderWithProviders(<RolesEditModal target={jane} me={{ isBoardMember: true }} boardCount={2} onClose={onClose} onSaved={onSaved} />);

        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(modals.openConfirmModal).not.toHaveBeenCalled();
        expect(onSaved).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("Save with a delta opens a confirm modal restating the delta, PATCHes only the delta, calls onSaved + onClose on success", async () => {
        const onSaved = jest.fn();
        const onClose = jest.fn();
        renderWithProviders(<RolesEditModal target={jane} me={{ isBoardMember: true }} boardCount={2} onClose={onClose} onSaved={onSaved} />);

        fireEvent.click(screen.getByLabelText("Operations")); // grant
        fireEvent.click(screen.getByLabelText("Keyholder")); // revoke (was checked)
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(modals.openConfirmModal).toHaveBeenCalledTimes(1);
        const call = (modals.openConfirmModal as jest.Mock).mock.calls[0][0];
        // Rendered into its own detached container (and unmounted immediately after)
        // so its text doesn't collide with anything already on the page.
        const { container, unmount } = renderWithProviders(call.children);
        expect(container.textContent).toContain("Grant Operations");
        expect(container.textContent).toContain("Revoke Keyholder");
        expect(container.textContent).toContain("Jane Doe");
        unmount();

        const updatedUser = { id: 1, name: "Jane Doe", email: "jane@example.com", isSysadmin: false, isBoardMember: false, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: true };
        const patchFetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ user: updatedUser }),
        }));
        global.fetch = patchFetch as unknown as typeof fetch;

        await act(async () => {
            await call.onConfirm();
        });

        await waitFor(() => expect(patchFetch).toHaveBeenCalled());
        const [calledUrl, calledInit] = patchFetch.mock.calls[0] as unknown as [string, RequestInit];
        expect(calledUrl).toBe("/api/roles");
        expect(calledInit.method).toBe("PATCH");
        expect(JSON.parse(calledInit.body as string)).toEqual({ targetUserId: 1, isKeyholder: false, isOperations: true });

        expect(onSaved).toHaveBeenCalledWith(updatedUser);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    describe("canAccessStaging (ops-stg gate, sysadmin-only, not one of the five ROLE_FLAGS)", () => {
        it("is hidden for a board-only actor (not board-symmetric like the five switches above)", () => {
            renderWithProviders(<RolesEditModal target={stagingTarget} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);
            expect(screen.queryByLabelText(/Staging access/)).not.toBeInTheDocument();
        });

        it("is visible and togglable for a sysadmin actor", () => {
            renderWithProviders(<RolesEditModal target={stagingTarget} me={{ isSysadmin: true }} boardCount={2} onClose={jest.fn()} onSaved={jest.fn()} />);
            expect(screen.getByLabelText(/Staging access/)).not.toBeChecked();
        });

        it("Save with only a staging delta PATCHes canAccessStaging and nothing else", async () => {
            const onSaved = jest.fn();
            const onClose = jest.fn();
            renderWithProviders(<RolesEditModal target={stagingTarget} me={{ isSysadmin: true }} boardCount={2} onClose={onClose} onSaved={onSaved} />);

            fireEvent.click(screen.getByLabelText(/Staging access/));
            fireEvent.click(screen.getByRole("button", { name: "Save" }));

            expect(modals.openConfirmModal).toHaveBeenCalledTimes(1);
            const call = (modals.openConfirmModal as jest.Mock).mock.calls[0][0];
            const { container, unmount } = renderWithProviders(call.children);
            expect(container.textContent).toContain("Grant staging access");
            unmount();

            const updatedUser = { ...stagingTarget, canAccessStaging: true };
            const patchFetch = jest.fn(async () => ({
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ user: updatedUser }),
            }));
            global.fetch = patchFetch as unknown as typeof fetch;

            await act(async () => {
                await call.onConfirm();
            });

            await waitFor(() => expect(patchFetch).toHaveBeenCalled());
            const [, calledInit] = patchFetch.mock.calls[0] as unknown as [string, RequestInit];
            expect(JSON.parse(calledInit.body as string)).toEqual({ targetUserId: 3, canAccessStaging: true });
            expect(onSaved).toHaveBeenCalledWith(updatedUser);
        });
    });

    it("reverts the switches and toasts on a 409, without calling onSaved/onClose", async () => {
        const onSaved = jest.fn();
        const onClose = jest.fn();
        renderWithProviders(<RolesEditModal target={jane} me={{ isBoardMember: true }} boardCount={2} onClose={onClose} onSaved={onSaved} />);

        fireEvent.click(screen.getByLabelText("Operations")); // grant
        fireEvent.click(screen.getByLabelText("Keyholder")); // revoke (was checked)
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        const call = (modals.openConfirmModal as jest.Mock).mock.calls[0][0];
        const patchFetch = jest.fn(async () => ({
            ok: false,
            status: 409,
            json: async () => ({ error: "Cannot remove the last board member" }),
            text: async () => JSON.stringify({ error: "Cannot remove the last board member" }),
        }));
        global.fetch = patchFetch as unknown as typeof fetch;

        await act(async () => {
            await call.onConfirm();
        });

        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(
                expect.objectContaining({ color: "red", message: "Cannot remove the last board member" }),
            ),
        );

        // Reverted: the modal's own switches snap back to Jane's last-known-good state.
        expect(screen.getByLabelText("Keyholder")).toBeChecked();
        expect(screen.getByLabelText("Operations")).not.toBeChecked();
        expect(onSaved).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it("warns when the grantee's check isn't current, and saves with the acknowledgement on Got it", async () => {
        const onSaved = jest.fn();
        renderWithProviders(<RolesEditModal target={jane} me={{ isBoardMember: true }} boardCount={2} onClose={jest.fn()} onSaved={onSaved} />);

        fireEvent.click(screen.getByLabelText("Operations"));
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        const confirm = (modals.openConfirmModal as jest.Mock).mock.calls[0][0];

        const warning = { error: "This person isn't current on their background check.", code: "CHECK_ACKNOWLEDGEMENT_REQUIRED" };
        const updatedUser = { ...jane, isOperations: true };
        const patchFetch = jest.fn()
            .mockResolvedValueOnce({ ok: false, status: 409, text: async () => JSON.stringify(warning) })
            .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ user: updatedUser }) });
        global.fetch = patchFetch as unknown as typeof fetch;

        await act(async () => {
            await confirm.onConfirm();
        });

        expect(modals.openConfirmModal).toHaveBeenCalledTimes(2);
        const ack = (modals.openConfirmModal as jest.Mock).mock.calls[1][0];
        expect(ack.labels.confirm).toBe("Got it");
        expect(notifications.show).not.toHaveBeenCalled();
        expect(onSaved).not.toHaveBeenCalled();

        await act(async () => {
            await ack.onConfirm();
        });

        const body = (call: number) => JSON.parse((patchFetch.mock.calls[call][1] as RequestInit).body as string);
        expect(body(0)).toEqual({ targetUserId: 1, isOperations: true });
        expect(body(1)).toEqual({ targetUserId: 1, isOperations: true, acknowledgeCheck: true });
        expect(onSaved).toHaveBeenCalledWith(updatedUser);
    });

    it("toasts a network error and reverts when the PATCH fetch rejects", async () => {
        const onSaved = jest.fn();
        const onClose = jest.fn();
        renderWithProviders(<RolesEditModal target={jane} me={{ isBoardMember: true }} boardCount={2} onClose={onClose} onSaved={onSaved} />);

        fireEvent.click(screen.getByLabelText("Operations")); // grant
        fireEvent.click(screen.getByLabelText("Keyholder")); // revoke (was checked)
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        const call = (modals.openConfirmModal as jest.Mock).mock.calls[0][0];
        global.fetch = jest.fn(() => Promise.reject(new Error("network down"))) as unknown as typeof fetch;

        await act(async () => {
            await call.onConfirm();
        });

        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(
                expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false }),
            ),
        );
        expect(screen.getByLabelText("Keyholder")).toBeChecked();
        expect(screen.getByLabelText("Operations")).not.toBeChecked();
        expect(onSaved).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });
});
