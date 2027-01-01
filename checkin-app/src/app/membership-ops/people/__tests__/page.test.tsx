/* eslint-disable @typescript-eslint/no-require-imports -- jest.mock factories are hoisted above imports */
import { screen, waitFor, fireEvent, within } from "@testing-library/react";
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
import { notifications } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, resetRtl, setSession } from "@/test-helpers/rtl";
import { PHONE_ERROR } from "@/lib/phone";
import { grantableYears } from "@/lib/programYear";
import { APP_TIMEZONE, calendarDayIn } from "@/lib/time";
import { settleAfter } from "@/test-helpers/settle";
import AdminParticipantsIndex from "../page";

beforeEach(() => {
    resetRtl();
    // Default actor for the tests below: a board member, who holds
    // every affordance this suite exercises (Details/Household/Assign/Bulk
    // Import/+New Person/+ Add contact).
    setSession({ id: 999, isBoardMember: true });
    (notifications.show as jest.Mock).mockClear();
});

const alice = { id: 1, name: "Alice A", email: "alice@example.com", phone: "555-555-1111", household: null };
const bob = {
    id: 2,
    name: "Bob B",
    email: null,
    phone: null,
    household: { id: 20, name: "The B Family", householdMembers: [{ id: 2, name: "Bob B", email: null }, { id: 3, name: "Sis B", email: "sis@example.com" }] },
};
const carol = { id: 3, name: "Carol C", email: null, phone: null, household: null };
const dave = {
    id: 4,
    name: "Dave D",
    email: "dave@example.com",
    phone: null,
    household: { id: 30, name: "Dave Household", householdMembers: [{ id: 4, name: "Dave D", email: "dave@example.com" }] },
};

describe("AdminParticipantsIndex", () => {
    it("searches, sorts, and edits a participant's details", async () => {
        mockFetchJson({
            "/api/people/search": { people: [alice, bob] },
            "/api/membership-ops/people/1": { participant: { id: 1, name: "Alice A", email: "alice@new.com", phone: "555-555-2222" } },
        });
        renderWithProviders(<AdminParticipantsIndex />);

        expect(await screen.findByText("Alice A")).toBeInTheDocument();
        expect(screen.getByText("Bob B")).toBeInTheDocument();
        expect(screen.getByText("The B Family")).toBeInTheDocument();
        expect(screen.getByText("No email")).toBeInTheDocument();

        // toggle sort by name both directions (this reorders the rows, hence the
        // row lookup by text below rather than a fixed row index)
        fireEvent.click(screen.getByRole("button", { name: /Name/ }));
        fireEvent.click(screen.getByRole("button", { name: /Name/ }));

        fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "ali" } });
        await waitFor(() => expect(screen.getByPlaceholderText("Search by name, email, or ID...")).toHaveValue("ali"));

        // Scope to Alice's row rather than a fixed index — the sort toggles above can reorder rows.
        const aliceRow = screen.getByText("Alice A").closest("tr")!;
        fireEvent.click(within(aliceRow).getByRole("button", { name: "Details" }));

        expect(await screen.findByText("Edit Person")).toBeInTheDocument();
        expect(screen.getByText(/Printed on name badges exactly as typed/)).toBeInTheDocument();
        const emailInput = screen.getByLabelText("Email Address");
        expect(screen.queryByLabelText(/Reason for the email change/)).not.toBeInTheDocument();
        fireEvent.change(emailInput, { target: { value: "alice@new.com" } });
        fireEvent.change(screen.getByLabelText(/Reason for the email change/), { target: { value: "Alice asked by phone" } });
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));

        await waitFor(() => expect(screen.queryByText("Edit Person")).not.toBeInTheDocument());
        expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Person updated successfully!" }));
        const put = (global.fetch as jest.Mock).mock.calls.find(([url]) => String(url).endsWith("/api/membership-ops/people/1"));
        expect(JSON.parse(String(put?.[1]?.body))).toEqual(expect.objectContaining({ email: "alice@new.com", emailChangeReason: "Alice asked by phone" }));
    });

    it("a sysadmin who is not on the board cannot edit the email", async () => {
        setSession({ id: 999, isSysadmin: true });
        mockFetchJson({ "/api/people/search": { people: [alice] } });
        renderWithProviders(<AdminParticipantsIndex />);

        fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "ali" } });
        const aliceRow = (await screen.findByText("Alice A")).closest("tr")!;
        fireEvent.click(within(aliceRow).getByRole("button", { name: "Details" }));

        expect(await screen.findByLabelText("Email Address")).toBeDisabled();
        expect(screen.getByText("Only a board member can change a person's email.")).toBeInTheDocument();
    });

    it("shows a bad phone on its box and saves only once it is fixed or cleared", async () => {
        const fetchMock = mockFetchJson({
            "/api/people/search": { people: [{ ...alice, phone: "555-1111" }] },
            "/api/membership-ops/people/1": { participant: alice },
        });
        renderWithProviders(<AdminParticipantsIndex />);
        const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");

        fireEvent.click(await screen.findByRole("button", { name: "Details" }));
        const phone = await screen.findByLabelText("Phone Number");
        expect(screen.queryByText(PHONE_ERROR)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        expect(await screen.findByText(PHONE_ERROR)).toBeInTheDocument();
        expect(puts()).toHaveLength(0);

        fireEvent.change(phone, { target: { value: "" } });
        expect(screen.queryByText(PHONE_ERROR)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        await waitFor(() => expect(puts()).toHaveLength(1));
        expect(JSON.parse(String(puts()[0][1]?.body))).toMatchObject({ phone: "" });
    });

    it("shows an email the server would refuse on its box, and saves once it is fixed", async () => {
        const fetchMock = mockFetchJson({
            "/api/people/search": { people: [alice] },
            "/api/membership-ops/people/1": { participant: alice },
        });
        renderWithProviders(<AdminParticipantsIndex />);
        const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");

        fireEvent.click(await screen.findByRole("button", { name: "Details" }));
        const email = await screen.findByLabelText("Email Address");
        fireEvent.change(email, { target: { value: "jane@localhost" } });
        fireEvent.change(screen.getByLabelText(/Reason for the email change/), { target: { value: "Asked by phone" } });
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        expect(await screen.findByText("Invalid email format")).toBeInTheDocument();
        expect(puts()).toHaveLength(0);

        fireEvent.change(email, { target: { value: "jane@example.com" } });
        expect(screen.queryByText("Invalid email format")).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        await waitFor(() => expect(puts()).toHaveLength(1));
        expect(JSON.parse(String(puts()[0][1]?.body))).toMatchObject({ email: "jane@example.com" });
    });

    it("doesn't let a blank phone or a badly formed email on file block another edit", async () => {
        const fetchMock = mockFetchJson({
            "/api/people/search": { people: [{ ...carol, email: "carol@localhost" }] },
            "/api/membership-ops/people/3": { participant: carol },
        });
        renderWithProviders(<AdminParticipantsIndex />);

        fireEvent.click(await screen.findByRole("button", { name: "Details" }));
        fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: "Carol D" } });
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1));
    });

    it("offers no background-check date field and never sends a date", async () => {
        const fetchMock = mockFetchJson({
            "/api/people/search": { people: [{ ...alice, lastBackgroundCheck: "2025-01-10T00:00:00.000Z" }] },
            "/api/membership-ops/people/1": { participant: alice },
        });
        renderWithProviders(<AdminParticipantsIndex />);

        fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "ali" } });
        const aliceRow = (await screen.findByText("Alice A")).closest("tr")!;
        fireEvent.click(within(aliceRow).getByRole("button", { name: "Details" }));
        expect(await screen.findByText("Edit Person")).toBeInTheDocument();
        expect(screen.queryByLabelText("Last Background Check Review")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Person updated successfully!" })));
        const put = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/api/membership-ops/people/1"));
        expect(JSON.parse(String(put?.[1]?.body))).not.toHaveProperty("lastBackgroundCheck");
    });

    it("assigns a new household to a participant with none", async () => {
        mockFetchJson({
            "/api/people/search": { people: [carol] },
            "/api/membership-ops/people/3/household": {
                participant: { ...carol, household: { id: 50, name: "Carol Household", householdMembers: [{ id: 3, name: "Carol C", email: null }] } },
            },
        });
        renderWithProviders(<AdminParticipantsIndex />);

        expect(await screen.findByText("Carol C")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Assign" }));
        expect(await screen.findByText("Assign Household to Carol C")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Create New Household" }));

        await waitFor(() => expect(screen.queryByText("Assign Household to Carol C")).not.toBeInTheDocument());
        expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Household assigned successfully!" }));
    });

    it("sorts by the household and email columns, and toggles direction back to ascending", async () => {
        mockFetchJson({ "/api/people/search": { people: [alice, bob] } });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Alice A")).toBeInTheDocument();

        const headers = screen.getAllByRole("columnheader");
        fireEvent.click(within(headers[3]).getByRole("button")); // Household asc
        fireEvent.click(within(headers[3]).getByRole("button")); // Household desc
        fireEvent.click(within(headers[2]).getByRole("button")); // Email

        fireEvent.click(within(headers[1]).getByRole("button")); // Name asc (was id)
        fireEvent.click(within(headers[1]).getByRole("button")); // Name desc
        fireEvent.click(within(headers[1]).getByRole("button")); // Name asc again

        expect(screen.getByText("Bob B")).toBeInTheDocument();
    });

    it("shows an empty state when the search returns no participants", async () => {
        mockFetchJson({ "/api/people/search": { people: [] } });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(screen.queryByText("No people found.")).not.toBeInTheDocument();

        fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "zzz" } });
        expect(await screen.findByText("No people found.")).toBeInTheDocument();
    });

    it("shows a failed search in place of the list, not an empty result", async () => {
        global.fetch = jest.fn(async () => new Response(JSON.stringify({ error: "Search is down" }), { status: 403 })) as unknown as typeof fetch;
        renderWithProviders(<AdminParticipantsIndex />);
        fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "zzz" } });

        expect(await screen.findByText("Search is down")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
        expect(screen.queryByText("No people found.")).not.toBeInTheDocument();
        expect(screen.getByPlaceholderText("Search by name, email, or ID...")).toBeInTheDocument();
    });

    it("pulls a participant from an existing household into a new one via the confirm step", async () => {
        mockFetchJson({
            "/api/people/search": { people: [bob] },
            "/api/membership-ops/people/2/household": { participant: { ...bob, household: null } },
        });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Bob B")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Details" }));
        expect(await screen.findByText("Edit Person")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Move to Another Household" }));

        expect(await screen.findByText("Assign Household to Bob B")).toBeInTheDocument();
        expect(screen.getByText(/Current Household: The B Family/)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Pull from household and start a new one" }));
        expect(await screen.findByText("Are you sure?")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Go Back" }));
        expect(screen.queryByText("Are you sure?")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Pull from household and start a new one" }));
        expect(await screen.findByText("Are you sure?")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Yes, Proceed" }));

        await waitFor(() => expect(screen.queryByText("Assign Household to Bob B")).not.toBeInTheDocument());
        expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Household assigned successfully!" }));
    });

    it("changes a single-member household by searching and selecting a new one via EntityPicker", async () => {
        mockFetchJson({
            "/api/people/search": { people: [dave] },
            "/api/membership-ops/households?q=": { households: [{ id: 99, name: "New Fam", householdMembers: [{ id: 50, name: "Existing Member", email: null }] }] },
            "/api/membership-ops/people/4/household": {
                participant: { ...dave, household: { id: 99, name: "New Fam", householdMembers: [{ id: 50, name: "Existing Member", email: null }, { id: 4, name: "Dave D", email: "dave@example.com" }] } },
            },
        });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Dave D")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Details" }));
        fireEvent.click(await screen.findByRole("button", { name: "Move to Another Household" }));
        expect(await screen.findByText("Assign Household to Dave D")).toBeInTheDocument();

        // A lone member's household can't be "pulled from" (nothing left behind).
        expect(screen.queryByRole("button", { name: /Pull from household/ })).not.toBeInTheDocument();

        fireEvent.change(screen.getByPlaceholderText("Search households..."), { target: { value: "New" } });
        expect(await screen.findByText("New Fam")).toBeInTheDocument();
        fireEvent.click(screen.getByText("New Fam"));

        // Clear the selection and re-pick it to also exercise EntityPicker's onClear.
        fireEvent.click(screen.getByRole("button", { name: "Clear" }));
        fireEvent.change(screen.getByPlaceholderText("Search households..."), { target: { value: "New" } });
        expect(await screen.findByText("New Fam")).toBeInTheDocument();
        fireEvent.click(screen.getByText("New Fam"));

        fireEvent.click(screen.getByRole("button", { name: "Change Household" }));
        await waitFor(() => expect(screen.queryByText("Assign Household to Dave D")).not.toBeInTheDocument());
        expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Household assigned successfully!" }));
    });

    it("surfaces a server error message when assigning a household fails", async () => {
        mockFetchJson({ "/api/people/search": { people: [carol] } });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Carol C")).toBeInTheDocument();

        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/api/people/search")) return new Response(JSON.stringify({ people: [carol] }));
            return new Response(JSON.stringify({ error: "Household is full" }), { status: 400 });
        });

        fireEvent.click(screen.getByRole("button", { name: "Assign" }));
        fireEvent.click(await screen.findByRole("button", { name: "Create New Household" }));
        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Household is full", color: "red" })),
        );
    });

    it("shows a network-error notification when assigning a household throws", async () => {
        mockFetchJson({ "/api/people/search": { people: [carol] } });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Carol C")).toBeInTheDocument();

        global.fetch = jest.fn().mockRejectedValue(new Error("down"));
        fireEvent.click(screen.getByRole("button", { name: "Assign" }));
        fireEvent.click(await screen.findByRole("button", { name: "Create New Household" }));
        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Couldn't reach the server. Check your connection and try again.", color: "red" })),
        );
    });

    it("surfaces an error and a network-error notification when saving participant details fails", async () => {
        mockFetchJson({ "/api/people/search": { people: [alice] } });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Alice A")).toBeInTheDocument();

        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/api/people/search")) return new Response(JSON.stringify({ people: [alice] }));
            return new Response(JSON.stringify({ error: "Email already in use" }), { status: 400 });
        });
        fireEvent.click(screen.getByRole("button", { name: "Details" }));
        fireEvent.click(await screen.findByRole("button", { name: "Save Details" }));
        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Email already in use", color: "red" })),
        );
        expect(screen.getByText("Edit Person")).toBeInTheDocument();

        global.fetch = jest.fn().mockRejectedValue(new Error("down"));
        fireEvent.click(screen.getByRole("button", { name: "Save Details" }));
        await waitFor(() =>
            expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Couldn't reach the server. Check your connection and try again.", color: "red" })),
        );
    });

    it("cancels out of the edit participant modal", async () => {
        mockFetchJson({ "/api/people/search": { people: [alice] } });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Alice A")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Details" }));
        expect(await screen.findByText("Edit Person")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByText("Edit Person")).not.toBeInTheDocument());
    });

    it("opens Edit Household Info from a row's Household button, saves via the admin household modal, and re-reads the list", async () => {
        let saved = false;
        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/api/people/search")) {
                const household = saved ? { ...bob.household!, name: "The B Family Updated" } : bob.household;
                return new Response(JSON.stringify({ people: [{ ...bob, household }] }));
            }
            if (url.includes("/api/membership-ops/households?id=20")) {
                const body = { household: { id: 20, name: "The B Family", emergencyContactName: null, emergencyContactPhone: null, householdMembers: bob.household!.householdMembers, householdLeads: [] } };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
            }
            if (url.includes("/api/membership-ops/households/20")) {
                saved = true;
                return { ok: true, status: 200, text: async () => JSON.stringify({ household: { id: 20, name: "The B Family Updated" } }) } as Response;
            }
            return { ok: false, status: 404, json: async () => ({}) } as Response;
        });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Bob B")).toBeInTheDocument();

        const bobRow = screen.getByText("Bob B").closest("tr")!;
        fireEvent.click(within(bobRow).getByRole("button", { name: "Household" }));
        expect(await screen.findByText(/Edit Household Info/)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));

        await waitFor(() => expect(screen.queryByText(/Edit Household Info/)).not.toBeInTheDocument());
        expect(await screen.findByText("The B Family Updated")).toBeInTheDocument();
    });

    it("opens Edit Household Info from the details modal's household sub-action", async () => {
        mockFetchJson({ "/api/people/search": { people: [bob] } });
        global.fetch = jest.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/api/people/search")) return new Response(JSON.stringify({ people: [bob] }));
            if (url.includes("/api/membership-ops/households?id=20")) {
                const body = { household: { id: 20, name: "The B Family", householdMembers: bob.household!.householdMembers } };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
            }
            return { ok: false, status: 404, json: async () => ({}) } as Response;
        });
        renderWithProviders(<AdminParticipantsIndex />);
        expect(await screen.findByText("Bob B")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Details" }));
        expect(await screen.findByText("Edit Person")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Edit Household Info" }));
        expect(await screen.findByText(/Edit Household Info —/)).toBeInTheDocument();
        await waitFor(() => expect(screen.queryByText("Edit Person")).not.toBeInTheDocument());
    });

    describe("Add-contact modal", () => {
        it("renders for a board session, creates a contact via POST /api/membership-ops/contacts, and prepends the row", async () => {
            // One fetch stand-in installed BEFORE render, covering both endpoints the
            // page calls. Swapping global.fetch mid-test (after render) would race the
            // page's own 250ms search-debounce: if that debounce's GET fires (and calls
            // setResults) AFTER the POST below, it clobbers the optimistic prepend with
            // its own (empty) response — a single stable mock avoids that entirely.
            const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/api/membership-ops/contacts")) {
                    // Honest shape: pinned to the route's actual re-fetch include
                    // (`household: { include: { householdMembers: { select: { id, name,
                    // email } } } }`) — createParticipantWithHousehold always gives a
                    // brand-new contact a single-person household named after them, and
                    // the client's HouseholdRef type requires householdMembers, so a mock
                    // missing it would pass here while the real (bare `household: true`)
                    // route TypeErrors the Assign-household render path in prod.
                    return new Response(JSON.stringify({
                        success: true,
                        participant: { id: 50, name: "Ada Lovelace", email: "ada@example.com", phone: null, household: { id: 77, name: "Ada Lovelace", householdMembers: [{ id: 50, name: "Ada Lovelace", email: "ada@example.com" }] } },
                    }));
                }
                return new Response(JSON.stringify({ people: [] }));
            });
            global.fetch = fetchMock as unknown as typeof fetch;

            renderWithProviders(<AdminParticipantsIndex />);
            // Let the initial search-debounce fetch fire and settle before creating a
            // contact, so it can't land its (empty) setResults after the prepend below.
            await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/people/search"))).toBe(true));

            fireEvent.click(await screen.findByRole("button", { name: "+ Add contact" }));
            expect(await screen.findByText("Add Contact")).toBeInTheDocument();

            // Mantine's required-field asterisk is a separate (aria-hidden) span but
            // still part of the label's text content, so the accessible label is
            // "Name *" / "Email *" — match with a regex, not an exact string.
            fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Ada Lovelace" } });
            fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: "ada@example.com" } });
            fireEvent.click(screen.getByLabelText("Over 25"));

            fireEvent.click(screen.getByRole("button", { name: "Add" }));

            await waitFor(() => expect(screen.queryByText("Add Contact")).not.toBeInTheDocument());
            const contactCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/membership-ops/contacts"));
            expect(JSON.parse(String((contactCall as unknown as [string, RequestInit])[1].body))).toMatchObject({ dob: null, over25: true });
            // "Ada Lovelace" renders twice in the prepended row — once as the person's
            // Name cell, once as the Household cell (a solo household is named after its
            // one member) — proving the household name came along, not just the person.
            expect(await screen.findAllByText("Ada Lovelace")).toHaveLength(2);
            expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Contact added." }));
            expect(fetchMock).toHaveBeenCalledWith(
                "/api/membership-ops/contacts",
                expect.objectContaining({ method: "POST" }),
            );

            // The path under test: create -> prepend -> select ->
            // canSubmitAssign/canChangeHousehold. Those two are computed at component
            // top level off selectedParticipant.household.householdMembers, so opening
            // the Assign flow for the freshly-created row (via Details -> "Move to
            // Another Household", since a solo household shows the Household button,
            // not Assign) must not throw when the prepended row is missing that array.
            fireEvent.click(screen.getByRole("button", { name: "Details" }));
            fireEvent.click(await screen.findByRole("button", { name: "Move to Another Household" }));
            expect(await screen.findByText("Assign Household to Ada Lovelace")).toBeInTheDocument();
        }, 15000);

        it("sends an adult whose exact age is to come, and offers no child choice", async () => {
            const fetchMock = mockFetchJson({
                "/api/people/search": { people: [] },
                "/api/membership-ops/contacts": { participant: { id: 50, name: "Ada", email: "ada@example.com", phone: null, household: { id: 77, name: "Ada", householdMembers: [] } } },
            });
            renderWithProviders(<AdminParticipantsIndex />);
            fireEvent.click(await screen.findByRole("button", { name: "+ Add contact" }));
            fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: "Ada" } });
            fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: "ada@example.com" } });
            expect(screen.queryByLabelText(/^Child/)).not.toBeInTheDocument();
            fireEvent.click(screen.getByLabelText("Adult, exact age to come"));
            expect(screen.queryByLabelText("Date of birth")).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole("button", { name: "Add" }));
            await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/contacts", expect.objectContaining({
                body: JSON.stringify({ name: "Ada", email: "ada@example.com", dob: null, over25: false, ageToCome: "ADULT" }),
            })));
        });

        it("warns that someone on file has the name, and adds the contact only once told to anyway", async () => {
            const posts: Record<string, unknown>[] = [];
            global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                if (!String(input).includes("/api/membership-ops/contacts")) return new Response(JSON.stringify({ people: [] }));
                const body = JSON.parse(String(init?.body));
                posts.push(body);
                return body.acknowledgeSameName
                    ? new Response(JSON.stringify({ participant: { id: 50, name: "Ada", email: "ada@example.com", phone: null, household: { id: 77, name: "Ada", householdMembers: [] } } }))
                    : new Response(JSON.stringify({ error: "Already on file with this name: Ada (#3).", code: "SAME_NAME_ACKNOWLEDGEMENT_REQUIRED" }), { status: 409 });
            }) as unknown as typeof fetch;
            renderWithProviders(<AdminParticipantsIndex />);
            fireEvent.click(await screen.findByRole("button", { name: "+ Add contact" }));
            fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: "Ada" } });
            fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: "ada@example.com" } });
            fireEvent.click(screen.getByLabelText("Over 25"));
            fireEvent.click(screen.getByRole("button", { name: "Add" }));

            expect(await screen.findByText("Already on file with this name: Ada (#3).")).toBeInTheDocument();
            expect(posts).toHaveLength(1);
            expect(posts[0]).not.toHaveProperty("acknowledgeSameName");
            fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Ada B" } });
            expect(screen.queryByText("Already on file with this name: Ada (#3).")).not.toBeInTheDocument();
            fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Ada" } });
            fireEvent.click(screen.getByRole("button", { name: "Add a new person anyway" }));
            await waitFor(() => expect(screen.queryByText("Add Contact")).not.toBeInTheDocument());
            expect(posts[1]).toMatchObject({ name: "Ada", acknowledgeSameName: true });
        }, 15000);

        it("shows an email the server would refuse on its box, and adds the contact once it is fixed", async () => {
            const fetchMock = mockFetchJson({
                "/api/people/search": { people: [] },
                "/api/membership-ops/contacts": { participant: carol },
            });
            renderWithProviders(<AdminParticipantsIndex />);
            const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");

            fireEvent.click(await screen.findByRole("button", { name: "+ Add contact" }));
            fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: "Ada" } });
            fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: "ada@localhost" } });
            fireEvent.click(screen.getByLabelText("Over 25"));
            fireEvent.click(screen.getByRole("button", { name: "Add" }));
            expect(await screen.findByText("A valid email is required")).toBeInTheDocument();
            expect(posts()).toHaveLength(0);

            fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: "ada@example.com " } });
            expect(screen.queryByText("A valid email is required")).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole("button", { name: "Add" }));
            await waitFor(() => expect(posts()).toHaveLength(1));
            expect(JSON.parse(String(posts()[0][1]?.body))).toMatchObject({ email: "ada@example.com" });
        }, 15000);

        it("shows the endpoint's owner-named message inline on the email field for a 409 duplicate", async () => {
            const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/api/membership-ops/contacts")) {
                    return new Response(JSON.stringify({ error: "This email already belongs to Jane Doe", fields: ["email"] }), { status: 409 });
                }
                return new Response(JSON.stringify({ people: [] }));
            });
            global.fetch = fetchMock as unknown as typeof fetch;

            renderWithProviders(<AdminParticipantsIndex />);
            await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/people/search"))).toBe(true));

            fireEvent.click(await screen.findByRole("button", { name: "+ Add contact" }));
            expect(await screen.findByText("Add Contact")).toBeInTheDocument();
            fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Dup" } });
            fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: "foo@x.com" } });
            fireEvent.click(screen.getByLabelText("Over 25"));

            fireEvent.click(screen.getByRole("button", { name: "Add" }));

            expect(await screen.findByText("This email already belongs to Jane Doe")).toBeInTheDocument();
            // The modal stays open on a 409 (only the field error shows), unlike the success path.
            expect(screen.getByText("Add Contact")).toBeInTheDocument();
        }, 15000);

        it.each([
            ["on the date of birth box when it is about the date", ["dob"]],
            ["as an error when it is about no box", undefined],
        ])("shows a refusal %s, and keeps the form open", async (_where, fields) => {
            const REFUSAL = "This contact can't be added.";
            const fetchMock = jest.fn(async (input: RequestInfo | URL) => String(input).includes("/api/membership-ops/contacts")
                ? new Response(JSON.stringify({ error: REFUSAL, fields }), { status: 400 })
                : new Response(JSON.stringify({ people: [] })));
            global.fetch = fetchMock as unknown as typeof fetch;
            renderWithProviders(<AdminParticipantsIndex />);
            await settleAfter("/api/people/search");

            fireEvent.click(await screen.findByRole("button", { name: "+ Add contact" }));
            fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: "Ada Lovelace" } });
            fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: "ada@example.com" } });
            fireEvent.change(screen.getByLabelText(/^Date of birth/), { target: { value: "1990-01-01" } });
            fireEvent.click(screen.getByRole("button", { name: "Add" }));

            if (fields) {
                expect(await screen.findByText(REFUSAL)).toBeInTheDocument();
                expect(screen.getByLabelText(/^Date of birth/)).toBeInvalid();
                expect(notifications.show).not.toHaveBeenCalled();
            } else {
                await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: REFUSAL })));
                expect(screen.getByLabelText(/^Date of birth/)).toBeValid();
            }
            expect(screen.getByText("Add Contact")).toBeInTheDocument();
        }, 15000);
    });

    describe("opening an individual agreement", () => {
        const BOUNDARY = "2000-09-01T00:00:00.000Z";
        const AGREEMENT = "/api/membership-audit/person-agreement";

        it.each([
            ["says it opened", 200, {}, { message: "Individual agreement opened." }],
            ["shows why it was refused", 409, { error: "Alice A leads their household." }, { color: "red", message: "Alice A leads their household." }],
        ])("sends the person and the year picked, and %s", async (_what, status, answer, toast) => {
            const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                void init;
                const url = String(input);
                if (url.includes(AGREEMENT)) return new Response(JSON.stringify(answer), { status });
                if (url.includes("/api/settings/membership")) return new Response(JSON.stringify({ settings: { BoardSettings: { orgMembershipYearBoundary: BOUNDARY } } }));
                return new Response(JSON.stringify({ people: [alice] }));
            });
            global.fetch = fetchMock as unknown as typeof fetch;
            renderWithProviders(<AdminParticipantsIndex />);

            fireEvent.click(await screen.findByRole("button", { name: "Details" }));
            fireEvent.click(await screen.findByRole("button", { name: "Open individual agreement" }));
            await settleAfter("/api/settings/membership");
            const [{ year, label }] = grantableYears(new Date(BOUNDARY), calendarDayIn(new Date(), APP_TIMEZONE));
            fireEvent.click(await screen.findByRole("textbox", { name: /^Membership year this agreement is for/ }));
            fireEvent.click(await screen.findByRole("option", { name: label }));
            fireEvent.click(screen.getByRole("button", { name: "Open agreement" }));

            await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining(toast)));
            const sent = fetchMock.mock.calls.filter(([url]) => String(url).includes(AGREEMENT)).map(([, init]) => JSON.parse(String(init?.body)));
            expect(sent).toEqual([{ personId: 1, year }]);
        }, 15000);
    });
});
