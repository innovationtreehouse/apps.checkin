// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, setSession, setSearchParams, resetRtl, router } from "@/test-helpers/rtl";
import NewEventPage from "../page";

beforeEach(() => resetRtl());

const programs = [{ id: 1, name: "Robotics Club" }];

describe("NewEventPage", () => {
  it("says the program list failed and keeps the form", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({}); // every fetch 404s
    renderWithProviders(<NewEventPage />);

    expect(await screen.findByText("Couldn't load the programs")).toBeInTheDocument();
    expect(screen.getByLabelText("Event Name", { exact: false })).toBeInTheDocument();
  });

  it("loads programs and creates a one-off event", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs": programs, "/api/events": { id: 99 } });
    renderWithProviders(<NewEventPage />);

    expect(await screen.findByText("Schedule Event")).toBeInTheDocument();

    // Required fields render a trailing " *" inside the <label>, so match loosely.
    fireEvent.change(screen.getByLabelText("Event Name", { exact: false }), { target: { value: "Session 1" } });
    fireEvent.change(screen.getByLabelText("Date", { exact: false }), { target: { value: "2026-02-01" } });
    fireEvent.change(screen.getByLabelText("Start Time", { exact: false }), { target: { value: "18:00" } });
    fireEvent.change(screen.getByLabelText("End Time", { exact: false }), { target: { value: "20:00" } });

    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/events",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(router.push).toHaveBeenCalledWith("/program-ops/events");
  });

  it("sends the typed description, and an empty one when left blank", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs": programs, "/api/events": { id: 101 } });
    renderWithProviders(<NewEventPage />);
    await screen.findByText("Schedule Event");

    fireEvent.change(screen.getByLabelText("Event Name", { exact: false }), { target: { value: "Session 3" } });
    fireEvent.change(screen.getByLabelText("Date", { exact: false }), { target: { value: "2026-04-01" } });
    fireEvent.change(screen.getByLabelText("Start Time", { exact: false }), { target: { value: "18:00" } });
    fireEvent.change(screen.getByLabelText("End Time", { exact: false }), { target: { value: "20:00" } });
    const postedDescription = () => {
      const call = fetchMock.mock.calls.findLast(([url]) => url === "/api/events");
      return JSON.parse(String(call?.[1]?.body)).description;
    };

    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
    expect(postedDescription()).toBe("");

    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Bring safety glasses.\nDoors at 5:45." } });
    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(2));
    expect(postedDescription()).toBe("Bring safety glasses.\nDoors at 5:45.");
  });

  it("redirects to the program page when programId is set", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("programId=5");
    const fetchMock = mockFetchJson({ "/api/programs": programs, "/api/events": { id: 100 } });
    renderWithProviders(<NewEventPage />);

    await screen.findByText("Schedule Event");

    fireEvent.change(screen.getByLabelText("Event Name", { exact: false }), { target: { value: "Session 2" } });
    fireEvent.change(screen.getByLabelText("Date", { exact: false }), { target: { value: "2026-03-01" } });
    fireEvent.change(screen.getByLabelText("Start Time", { exact: false }), { target: { value: "10:00" } });
    fireEvent.change(screen.getByLabelText("End Time", { exact: false }), { target: { value: "12:00" } });

    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/events",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(router.push).toHaveBeenCalledWith("/program-ops/programs/5");
  });

  it("flags an end time before the start time", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs": programs });
    renderWithProviders(<NewEventPage />);
    await screen.findByText("Schedule Event");

    fireEvent.change(screen.getByLabelText("Start Time", { exact: false }), { target: { value: "18:00" } });
    fireEvent.change(screen.getByLabelText("End Time", { exact: false }), { target: { value: "17:00" } });
    expect(screen.getByText("End time must be after start time")).toBeInTheDocument();
  });

  it("flags a recurrence with no days and an end date before the start on the fields, and does not post", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs": programs });
    renderWithProviders(<NewEventPage />);
    await screen.findByText("Schedule Event");

    fireEvent.change(screen.getByLabelText("Event Name", { exact: false }), { target: { value: "Session 1" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Generate Recurring Events" }));
    fireEvent.change(screen.getByLabelText("Start Date", { exact: false }), { target: { value: "2026-02-10" } });
    fireEvent.change(screen.getByLabelText("Start Time", { exact: false }), { target: { value: "18:00" } });
    fireEvent.change(screen.getByLabelText("End Time", { exact: false }), { target: { value: "20:00" } });
    const until = screen.getByLabelText("Ends On", { exact: false });
    fireEvent.change(until, { target: { value: "2026-03-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));

    expect(screen.getByText("Pick at least one day of the week.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sun" })).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Tue" }));
    fireEvent.change(until, { target: { value: "2026-02-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));

    expect(until).toHaveAttribute("aria-invalid", "true");
    expect(until).toHaveFocus();
    expect(screen.getByText("The end date must be on or after the start date.")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/events", expect.objectContaining({ method: "POST" }));
  });

  it("flags a recurrence whose days miss the date range under Ends On, and does not post", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs": programs, "/api/events": { id: 102 } });
    renderWithProviders(<NewEventPage />);
    await screen.findByText("Schedule Event");

    fireEvent.change(screen.getByLabelText("Event Name", { exact: false }), { target: { value: "Session 1" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Generate Recurring Events" }));
    // Tuesday to Thursday, repeating on Sundays.
    fireEvent.change(screen.getByLabelText("Start Date", { exact: false }), { target: { value: "2026-02-10" } });
    fireEvent.change(screen.getByLabelText("Start Time", { exact: false }), { target: { value: "18:00" } });
    fireEvent.change(screen.getByLabelText("End Time", { exact: false }), { target: { value: "20:00" } });
    const until = screen.getByLabelText("Ends On", { exact: false });
    fireEvent.change(until, { target: { value: "2026-02-12" } });
    fireEvent.click(screen.getByRole("button", { name: "Sun" }));
    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));

    expect(until).toHaveAttribute("aria-invalid", "true");
    expect(until).toHaveAccessibleDescription(
      expect.stringContaining("The selected day(s) don't fall within the start–end date range. Pick a wider range or different days."),
    );
    expect(fetchMock).not.toHaveBeenCalledWith("/api/events", expect.anything());
    expect(router.push).not.toHaveBeenCalled();
  });

  it("counts the events a recurrence will create, and refuses one over the limit under Ends On", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/programs": programs, "/api/events": { id: 103 } });
    renderWithProviders(<NewEventPage />);
    await screen.findByText("Schedule Event");

    fireEvent.change(screen.getByLabelText("Event Name", { exact: false }), { target: { value: "Session 1" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Generate Recurring Events" }));
    fireEvent.change(screen.getByLabelText("Start Date", { exact: false }), { target: { value: "2027-01-04" } });
    fireEvent.change(screen.getByLabelText("Start Time", { exact: false }), { target: { value: "18:00" } });
    fireEvent.change(screen.getByLabelText("End Time", { exact: false }), { target: { value: "20:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Mon" }));
    const until = screen.getByLabelText("Ends On", { exact: false });
    fireEvent.change(until, { target: { value: "2028-01-31" } });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));

    expect(until).toHaveFocus();
    expect(until).toHaveAccessibleDescription(expect.stringContaining("at most 365 days"));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/events", expect.anything());

    fireEvent.change(until, { target: { value: "2028-01-03" } });
    expect(until).not.toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("status")).toHaveTextContent("This will create 53 events.");
    fireEvent.click(screen.getByRole("button", { name: "Create Event(s)" }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/program-ops/events"));
  });
});
