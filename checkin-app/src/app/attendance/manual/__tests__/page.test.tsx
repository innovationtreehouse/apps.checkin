/* eslint-disable @typescript-eslint/no-require-imports -- jest.mock factories are hoisted above imports */
import { screen, fireEvent, waitFor } from "@testing-library/react";
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
import { notifications } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import { pinTimezone } from "@/test-helpers/tz";
import { TimezoneProvider } from "@/components/TimezoneProvider";
import ManualAttendance from "../page";

beforeEach(() => {
    resetRtl();
    (notifications.show as jest.Mock).mockClear();
});

describe("ManualAttendance", () => {
    it("records a manual visit and shows a success message", async () => {
        setSession({ id: 1 });
        mockFetchJson({ "/api/attendance/manual": { ok: true } });
        renderWithProviders(<ManualAttendance />);

        const submit = screen.getByRole("button", { name: "Record Time Entry" });
        expect(submit).toBeDisabled();

        // "required" adds a visually-hidden "*" to the label text, so match by substring.
        // Supply a departure after arrival so client-side validation passes for a past date.
        fireEvent.change(screen.getByLabelText(/Arrival Time/), { target: { value: "2026-06-01T10:00" } });
        fireEvent.change(screen.getByLabelText(/Departure Time/), { target: { value: "2026-06-01T11:00" } });
        fireEvent.click(submit);

        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Visit recorded successfully." })),
        );
    });

    it("shows the server's refusal in the lower right", async () => {
        setSession({ id: 1 });
        global.fetch = jest.fn(async () =>
            new Response(JSON.stringify({ error: "That visit overlaps another one." }), { status: 400 }),
        ) as unknown as typeof fetch;
        renderWithProviders(<ManualAttendance />);

        // "required" adds a visually-hidden "*" to the label text, so match by substring.
        // Supply a departure after arrival so client-side validation passes for a past date.
        fireEvent.change(screen.getByLabelText(/Arrival Time/), { target: { value: "2026-06-01T10:00" } });
        fireEvent.change(screen.getByLabelText(/Departure Time/), { target: { value: "2026-06-01T11:00" } });
        fireEvent.click(screen.getByRole("button", { name: "Record Time Entry" }));

        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(
                expect.objectContaining({ color: "red", message: "That visit overlaps another one.", autoClose: false }),
            ),
        );
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("refuses a departure before the arrival without calling the server", async () => {
        setSession({ id: 1 });
        const fetchMock = mockFetchJson({ "/api/attendance/manual": { ok: true } });
        renderWithProviders(<ManualAttendance />);

        fireEvent.change(screen.getByLabelText(/Arrival Time/), { target: { value: "2026-06-01T10:00" } });
        fireEvent.change(screen.getByLabelText(/Departure Time/), { target: { value: "2026-06-01T09:00" } });
        fireEvent.click(screen.getByRole("button", { name: "Record Time Entry" }));

        expect(await screen.findByText("Departure time must be after arrival time")).toBeInTheDocument();
        expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/attendance/manual"))).toBe(false);
    });

    it("sends a departure up to five minutes ahead, and refuses one further ahead", async () => {
        jest.useFakeTimers({ advanceTimers: true, now: new Date("2026-01-15T17:00:00.000Z") });
        try {
            setSession({ id: 1 });
            const fetchMock = mockFetchJson({ "/api/attendance/manual": { ok: true } });
            renderWithProviders(<TimezoneProvider value="America/New_York"><ManualAttendance /></TimezoneProvider>);
            const submit = screen.getByRole("button", { name: "Record Time Entry" });

            fireEvent.change(screen.getByLabelText(/Arrival Time/), { target: { value: "2026-01-15T10:00" } });
            fireEvent.change(screen.getByLabelText(/Departure Time/), { target: { value: "2026-01-15T12:06" } });
            fireEvent.click(submit);
            expect(await screen.findByText("Departure time cannot be in the future.")).toBeInTheDocument();
            expect(fetchMock).not.toHaveBeenCalledWith("/api/attendance/manual", expect.anything());

            fireEvent.change(screen.getByLabelText(/Departure Time/), { target: { value: "2026-01-15T12:04" } });
            fireEvent.click(submit);
            await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual", expect.objectContaining({
                body: JSON.stringify({ arrivedAt: "2026-01-15T15:00:00.000Z", departedAt: "2026-01-15T17:04:00.000Z" }),
            })));
        } finally {
            jest.useRealTimers();
        }
    });

    it("offers a household lead their household's members", async () => {
        setSession({ id: 1, householdLead: true });
        mockFetchJson({
            "/api/household": { household: { householdMembers: [{ id: 1, name: "Lee Lead", email: "lee@example.com" }, { id: 2, name: "Kit Kid", email: "kit@example.com" }] } },
        });
        renderWithProviders(<ManualAttendance />);

        expect(await screen.findByText("Who is this visit for?")).toBeInTheDocument();
    });

    it("shows a failed household load above the form, which still records for the lead", async () => {
        setSession({ id: 1, householdLead: true });
        global.fetch = jest.fn(async () => new Response(JSON.stringify({ error: "Household not found" }), { status: 404 })) as unknown as typeof fetch;
        renderWithProviders(<ManualAttendance />);

        expect(await screen.findByText("Couldn't load your household")).toBeInTheDocument();
        expect(screen.getByText("Household not found")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Record Time Entry" })).toBeInTheDocument();
    });
});

describe("ManualAttendance in a browser outside the organization's zone", () => {
    pinTimezone("Asia/Tokyo");

    it("judges \"in the future\" and saves by the organization's clock", async () => {
        setSession({ id: 1 });
        const fetchMock = mockFetchJson({ "/api/attendance/manual": { ok: true } });
        // 12:00 noon in New York, already 2:00 AM the next day in Tokyo.
        jest.useFakeTimers({ advanceTimers: true, now: new Date("2026-01-15T17:00:00.000Z") });
        try {
            renderWithProviders(<TimezoneProvider value="America/New_York"><ManualAttendance /></TimezoneProvider>);
            const submit = screen.getByRole("button", { name: "Record Time Entry" });

            fireEvent.change(screen.getByLabelText(/Arrival Time/), { target: { value: "2026-01-15T13:00" } });
            fireEvent.change(screen.getByLabelText(/Departure Time/), { target: { value: "2026-01-15T14:00" } });
            fireEvent.click(submit);
            expect(await screen.findByText("Arrival time cannot be in the future.")).toBeInTheDocument();
            expect(screen.getByText("Departure time cannot be in the future.")).toBeInTheDocument();
            expect(fetchMock).not.toHaveBeenCalledWith("/api/attendance/manual", expect.anything());

            fireEvent.change(screen.getByLabelText(/Arrival Time/), { target: { value: "2026-01-15T10:00" } });
            fireEvent.change(screen.getByLabelText(/Departure Time/), { target: { value: "2026-01-15T11:00" } });
            fireEvent.click(submit);
            await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/attendance/manual", expect.objectContaining({
                body: JSON.stringify({ arrivedAt: "2026-01-15T15:00:00.000Z", departedAt: "2026-01-15T16:00:00.000Z" }),
            })));
        } finally {
            jest.useRealTimers();
        }
    });
});
