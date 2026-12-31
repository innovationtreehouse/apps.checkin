/* eslint-disable @typescript-eslint/no-require-imports -- jest.mock factories are hoisted above imports */
import { screen } from "@testing-library/react";
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));
import { pressFromKeyboard, renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import { ModalsProvider } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { pinTimezone } from "@/test-helpers/tz";
import HouseholdCheckins from "../page";
import { fireEvent, waitFor, within } from "@testing-library/react";

beforeEach(() => { resetRtl(); jest.mocked(notifications.show).mockClear(); });

describe("HouseholdCheckins", () => {
    pinTimezone();

    it("labels the ±7-day window on the filter date's own calendar days", async () => {
        setSession({ id: 1 });
        mockFetchJson({ "/api/household/visits": { visits: [] } });
        const { container } = renderWithProviders(<HouseholdCheckins />);

        fireEvent.change(await screen.findByLabelText("Lookup Date"), { target: { value: "2026-06-15" } });

        // 2026-06-15 ± 7d, UTC-pinned. Rendered in a wall-clock zone west of UTC
        // both labels slip to the 7th/21st.
        expect(container.textContent).toContain("6/8/2026");
        expect(container.textContent).toContain("6/22/2026");
        expect(container.textContent).not.toContain("6/7/2026");
        expect(container.textContent).not.toContain("6/21/2026");
    });


    // Evening in Chicago is already the next day in UTC, under either offset.
    it.each([
        ["CDT", "2026-06-16T01:00:00.000Z", "2026-06-15"],
        ["CST", "2026-01-16T00:30:00.000Z", "2026-01-15"],
    ])("defaults the lookup date to the org's day, not the UTC day, in the evening (%s)", async (_zone, now, expected) => {
        jest.useFakeTimers({ advanceTimers: true, now: new Date(now) });
        try {
            setSession({ id: 1 });
            mockFetchJson({ "/api/household/visits": { visits: [] } });
            renderWithProviders(<HouseholdCheckins />);

            expect(await screen.findByLabelText("Lookup Date")).toHaveValue(expected);
        } finally {
            jest.useRealTimers();
        }
    });

    it("shows a loader while the session resolves", () => {
        setSession(null, "loading");
        renderWithProviders(<HouseholdCheckins />);
        expect(screen.queryByText("Household Check-ins")).not.toBeInTheDocument();
    });

    it("lists past visits for the household", async () => {
        setSession({ id: 1 });
        mockFetchJson({
            "/api/household/visits": {
                visits: [
                    { id: 1, person: { name: "Kid One" }, event: { name: "Open Shop" }, arrivedAt: "2026-06-01T10:00:00.000Z", departedAt: "2026-06-01T11:00:00.000Z" },
                ],
            },
        });
        renderWithProviders(<HouseholdCheckins />);

        expect(await screen.findByText("Kid One")).toBeInTheDocument();
        expect(screen.getByText("Open Shop")).toBeInTheDocument();
    });

    it("shows a sibling's visit that arrives without times with empty time cells", async () => {
        setSession({ id: 1 });
        mockFetchJson({
            "/api/household/visits": {
                visits: [
                    { id: 1, person: { name: "Me" }, event: { name: "Open Shop" }, arrivedAt: "2026-06-01T10:00:00.000Z", departedAt: "2026-06-01T11:00:00.000Z" },
                    { id: 2, person: { name: "Sibling" }, event: { name: "Robotics" } },
                ],
            },
        });
        renderWithProviders(<HouseholdCheckins />);

        const siblingRow = (await screen.findByText("Sibling")).closest("tr");
        expect(siblingRow).not.toBeNull();
        const cells = within(siblingRow as HTMLElement).getAllByRole("cell");
        expect(cells.map((c) => c.textContent)).toEqual(["Sibling", "Robotics", "", "", ""]);
        expect(document.body.textContent).not.toMatch(/Invalid Date|NaN/);
        expect(screen.queryByText("Active")).not.toBeInTheDocument();
    });

    it("offers a lead no edit on a visit that arrives without times", async () => {
        setSession({ id: 1, householdLead: true });
        mockFetchJson({
            "/api/household/visits": {
                visits: [{ id: 2, person: { name: "Sibling" }, event: { name: "Robotics" } }],
            },
        });
        renderWithProviders(<HouseholdCheckins />);

        expect(await screen.findByText("Sibling")).toBeInTheDocument();
        expect(screen.queryByLabelText("Edit visit")).not.toBeInTheDocument();
        expect(screen.queryByText("Still checked in")).not.toBeInTheDocument();
    });

    it("tells a lead a member is still checked in, with no edit or delete on that visit", async () => {
        setSession({ id: 1, householdLead: true });
        mockFetchJson({
            "/api/household/visits": {
                visits: [{ id: 3, person: { name: "Kid One" }, event: null, arrivedAt: "2026-06-01T15:00:00.000Z", departedAt: null }],
            },
        });
        renderWithProviders(<HouseholdCheckins />);

        expect(await screen.findByText("Still checked in")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Edit visit" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Delete visit" })).not.toBeInTheDocument();
    });

    describe("correcting a household member's visit", () => {
        const short = { id: 5, person: { name: "Kid One" }, event: null, arrivedAt: "2026-06-01T15:00:10.000Z", departedAt: "2026-06-01T15:00:50.000Z" };
        const edit = async () => {
            setSession({ id: 1, householdLead: true });
            const fetchMock = mockFetchJson({ "/api/household/visits": { visits: [short] }, "/api/attendance/manual/5": {} });
            renderWithProviders(<HouseholdCheckins />);
            fireEvent.click(await screen.findByRole("button", { name: "Edit visit" }));
            return fetchMock;
        };

        it("shows a bad time on its box and sends nothing", async () => {
            const fetchMock = await edit();
            fireEvent.change(screen.getByLabelText("Departure time"), { target: { value: "2026-06-03T10:00" } });
            fireEvent.click(screen.getByRole("button", { name: "Save" }));

            expect(screen.getByText("A visit cannot be longer than 24 hours.")).toBeInTheDocument();
            expect(screen.getByLabelText("Departure time")).toHaveAttribute("aria-invalid", "true");
            expect(fetchMock).not.toHaveBeenCalledWith("/api/attendance/manual/5", expect.anything());
        });

        it("saves another change to a visit under a minute long, keeping its stored departure", async () => {
            const fetchMock = await edit();
            fireEvent.change(screen.getByLabelText("Arrival time"), { target: { value: "2026-06-01T09:30" } });
            fireEvent.click(screen.getByRole("button", { name: "Save" }));

            await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/5", expect.objectContaining({
                method: "PATCH", body: JSON.stringify({ arrivedAt: "2026-06-01T14:30:00.000Z", departedAt: short.departedAt }),
            })));
        });

        it("shows why the server refused a save, and keeps the typed time", async () => {
            const reads = await edit();
            const refusal = { error: "This visit overlaps another one." };
            global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
                init?.method === "PATCH"
                    ? { ok: false, status: 409, text: async () => JSON.stringify(refusal) } as Response
                    : reads(input, init)) as unknown as typeof fetch;
            fireEvent.change(screen.getByLabelText("Arrival time"), { target: { value: "2026-06-01T09:30" } });
            fireEvent.click(screen.getByRole("button", { name: "Save" }));

            await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: refusal.error, color: "red" })));
            expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ message: "Visit updated." }));
            expect(screen.getByLabelText("Arrival time")).toHaveValue("2026-06-01T09:30");
        });
    });

    describe("deleting a household member's visit", () => {
        const openDialog = async () => {
            setSession({ id: 1, householdLead: true });
            const fetchMock = mockFetchJson({
                "/api/household/visits": {
                    visits: [{ id: 5, person: { name: "Kid One" }, event: null, arrivedAt: "2026-06-01T15:00:00.000Z", departedAt: "2026-06-01T16:00:00.000Z" }],
                },
                "/api/attendance/manual/5": {},
            });
            renderWithProviders(<ModalsProvider><HouseholdCheckins /></ModalsProvider>);
            const trigger = await screen.findByRole("button", { name: "Delete visit" });
            pressFromKeyboard(trigger);
            const dialog = await screen.findByRole("dialog", { name: "Delete this visit?" });
            expect(dialog).toHaveTextContent("Kid One on 6/1/2026");
            return { fetchMock, trigger, dialog };
        };
        const deleted = expect.objectContaining({ method: "DELETE" });

        it("deletes it once confirmed", async () => {
            const { fetchMock, dialog } = await openDialog();
            fireEvent.click(within(dialog).getByRole("button", { name: "Delete visit" }));
            await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual/5", deleted));
        });

        it("changes nothing on Cancel, and returns focus to the button", async () => {
            const { fetchMock, trigger, dialog } = await openDialog();
            fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
            await waitFor(() => expect(trigger).toHaveFocus());
            expect(fetchMock).not.toHaveBeenCalledWith("/api/attendance/manual/5", deleted);
        });
    });

    it("shows the failure, not an empty history, when the load fails", async () => {
        setSession({ id: 1 });
        mockFetchJson({});
        renderWithProviders(<HouseholdCheckins />);

        expect(await screen.findByText("Couldn't load your household's visits")).toBeInTheDocument();
        expect(screen.queryByText("No historical visits found for your household.")).not.toBeInTheDocument();
    });
});
