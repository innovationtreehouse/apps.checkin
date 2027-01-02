type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { notifications, notificationsStore } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, resetRtl, setSession } from "@/test-helpers/rtl";
import SystemStatusUnsyncedScansPage from "../page";

beforeEach(() => resetRtl());
afterEach(() => act(() => notifications.clean()));

const scan = (over: Record<string, unknown> = {}) => ({
    id: 5,
    // 40 minutes ago, so the "40 min late" is a real computation, not a fixture string.
    timestamp: new Date(Date.now() - 40 * 60_000).toISOString(),
    location: "Main Entrance",
    reviewReason: "stale_replay",
    person: { id: 12, name: "Ada Lovelace" },
    ...over,
});

describe("SystemStatusUnsyncedScansPage", () => {
    it("renders the D7 row copy for a parked scan", async () => {
        mockFetchJson({ "/api/system-status/unsynced-scans": { scans: [scan()] } });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        // "Person X, scanned 2:14pm, 40 min late" — the time is formatted in the
        // org zone, so match the parts that do not depend on it.
        const row = await screen.findByText(/Ada Lovelace, scanned .*, 40 min late/);
        expect(row).toBeInTheDocument();
        expect(screen.getByText(/queued scan arrived after the freshness window/)).toBeInTheDocument();
    });

    it.each([{ isSysadmin: true }, { isBoardMember: true }])("links %j to the person's visits on the scan's day in the organization's zone", async (role) => {
        setSession({ id: 1, ...role });
        // 11:30 PM on March 1 in the default zone, already March 2 in UTC.
        mockFetchJson({ "/api/system-status/unsynced-scans": { scans: [scan({ timestamp: "2026-03-02T05:30:00.000Z" }), scan({ id: 6, person: null, scannedValue: "1234512345" })] } });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        const link = await screen.findByRole("link", { name: "Visit History" });
        expect(link).toHaveAttribute("href", "/facility-ops/visits?person=12&from=2026-03-01&to=2026-03-01");
    });

    it("shows a keyholder no Visit History link", async () => {
        setSession({ id: 1, isKeyholder: true });
        mockFetchJson({ "/api/system-status/unsynced-scans": { scans: [scan()] } });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        expect(await screen.findByRole("button", { name: "Record visit" })).toBeInTheDocument();
        expect(screen.queryByRole("link", { name: "Visit History" })).not.toBeInTheDocument();
    });

    // The fallback numbers the PERSON, not the RawBadgeLog row — two different
    // ids that only diverge when they differ, which is why this needs its own case.
    it("falls back to the person's id, not the scan row's, when the name is blank", async () => {
        mockFetchJson({
            "/api/system-status/unsynced-scans": {
                scans: [scan({ id: 5, person: { id: 12, name: null } })],
            },
        });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        expect(await screen.findByText(/Person #12, scanned /)).toBeInTheDocument();
        expect(screen.queryByText(/Person #5,/)).not.toBeInTheDocument();
    });

    it("shows an unresolvable read by its raw value, dismissible but not recordable", async () => {
        mockFetchJson({
            "/api/system-status/unsynced-scans": {
                scans: [scan({ person: null, scannedValue: "1234512345", reviewReason: "client_dead:unresolvable" })],
            },
        });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        expect(await screen.findByText(/Unreadable badge "1234512345", scanned /)).toBeInTheDocument();
        expect(screen.getByText(/matches no one on record/)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Record visit" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    });

    it("records a closed visit: departure entered, POSTed with the row id, queue re-read", async () => {
        let scans = [scan()];
        const fetchMock = mockFetchJson({
            "/api/system-status/unsynced-scans/5": () => { scans = []; return {}; },
            "/api/system-status/unsynced-scans": () => ({ scans }),
        });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        fireEvent.click(await screen.findByRole("button", { name: "Record visit" }));
        const dialog = await screen.findByRole("dialog");
        // "They left" is the pre-selected outcome; the button holds until a
        // departure is supplied.
        const confirm = within(dialog).getByRole("button", { name: "Record visit" });
        expect(confirm).toBeDisabled();
        fireEvent.change(within(dialog).getByLabelText("Departure time"), {
            target: { value: "2026-08-20T21:00" },
        });
        fireEvent.click(confirm);

        expect(fetchMock).toHaveBeenCalledWith(
            "/api/system-status/unsynced-scans/5",
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({
                    action: "record",
                    departedAt: "2026-08-21T02:00:00.000Z",
                }),
            }),
        );
        expect(await screen.findByText("● No scans awaiting review.")).toBeInTheDocument();
    });

    it("offers no way to leave a visit open: Record needs a departure", async () => {
        mockFetchJson({ "/api/system-status/unsynced-scans": { scans: [scan()] } });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        fireEvent.click(await screen.findByRole("button", { name: "Record visit" }));
        const dialog = await screen.findByRole("dialog");

        expect(within(dialog).queryByRole("radio")).not.toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Record visit" })).toBeDisabled();
    });

    it("surfaces the server's refusal and keeps the row", async () => {
        const fetchMock = mockFetchJson({
            "/api/system-status/unsynced-scans/5": {},
            "/api/system-status/unsynced-scans": { scans: [scan()] },
        });
        fetchMock.mockImplementationOnce(() =>
            Promise.resolve({ ok: true, json: () => Promise.resolve({ scans: [scan()] }) } as unknown as Response),
        );
        // env="test" renders dialogs inline, not through a portal, and turns the fade off, so a closed one leaves the page at once.
        renderWithProviders(<MantineProvider env="test"><SystemStatusUnsyncedScansPage /></MantineProvider>);
        fireEvent.click(await screen.findByRole("button", { name: "Record visit" }));
        fetchMock.mockImplementationOnce(() =>
            Promise.resolve({
                ok: false,
                status: 409,
                text: () => Promise.resolve(JSON.stringify({ error: "A visit already covers that scan time — dismiss the row instead." })),
            } as unknown as Response),
        );
        const dialog = await screen.findByRole("dialog");
        fireEvent.change(within(dialog).getByLabelText("Departure time"), { target: { value: "2026-08-20T17:00" } });
        fireEvent.click(within(dialog).getByRole("button", { name: "Record visit" }));

        await waitFor(() =>
            expect(notificationsStore.getState().notifications).toEqual([
                expect.objectContaining({
                    color: "red",
                    message: "A visit already covers that scan time — dismiss the row instead.",
                    autoClose: false,
                }),
            ]),
        );
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        expect(screen.queryByText("● No scans awaiting review.")).not.toBeInTheDocument();
    });

    it("dismisses a row by POSTing to it, then re-reads the queue", async () => {
        let scans = [scan()];
        // Longest key first: mockFetchJson matches by substring, so the list
        // route would otherwise swallow the dismiss URL.
        const fetchMock = mockFetchJson({
            "/api/system-status/unsynced-scans/5": () => { scans = []; return {}; },
            "/api/system-status/unsynced-scans": () => ({ scans }),
        });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
        const dialog = await screen.findByRole("dialog", { name: "Dismiss this scan?" });
        expect(dialog).toHaveTextContent(/This takes the scan by Ada Lovelace at .* off this list for good, so a visit can no longer be recorded from it here\. Attendance stays as it is now\./);
        expect(fetchMock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: "POST" }));

        fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
            "/api/system-status/unsynced-scans/5",
            expect.objectContaining({ method: "POST" }),
        ));
        expect(await screen.findByText("● No scans awaiting review.")).toBeInTheDocument();
    });

    it("shows a refused dismiss in the lower right and keeps the row", async () => {
        const list = mockFetchJson({ "/api/system-status/unsynced-scans": { scans: [scan()] } });
        global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
            init?.method === "POST"
                ? Promise.resolve(new Response(JSON.stringify({ error: "That scan was already handled." }), { status: 409 }))
                : list(input, init),
        ) as unknown as typeof fetch;
        renderWithProviders(<SystemStatusUnsyncedScansPage />);
        fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
        fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Dismiss" }));

        await waitFor(() =>
            expect(notificationsStore.getState().notifications).toEqual([
                expect.objectContaining({ color: "red", message: "That scan was already handled.", autoClose: false }),
            ]),
        );
        expect(screen.getByText(/Ada Lovelace, scanned/)).toBeInTheDocument();
    });

    it("shows the failure, not an all-clear, when the load fails", async () => {
        mockFetchJson({});
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        expect(await screen.findByText("Couldn't load unsynced scans")).toBeInTheDocument();
        expect(screen.queryByText("● No scans awaiting review.")).not.toBeInTheDocument();
    });

    it("shows an empty state when nothing is awaiting review", async () => {
        mockFetchJson({ "/api/system-status/unsynced-scans": { scans: [] } });
        renderWithProviders(<SystemStatusUnsyncedScansPage />);

        expect(await screen.findByText("● No scans awaiting review.")).toBeInTheDocument();
    });
});
