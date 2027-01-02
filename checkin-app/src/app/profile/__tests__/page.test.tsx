/* eslint-disable @typescript-eslint/no-require-imports -- jest.mock factories are hoisted above imports */
import { screen, fireEvent, waitFor } from "@testing-library/react";
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn() } }));
import { renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import { notifications } from "@mantine/notifications";
import { useSession } from "next-auth/react";
import { AGE_LEAD_ONLY_REFUSAL } from "@/lib/person/adultDob";
import { PHONE_ERROR } from "@/lib/phone";
import ProfilePage from "../page";

beforeEach(() => { resetRtl(); (notifications.show as jest.Mock).mockClear(); });

describe("ProfilePage", () => {
    it("loads an adult's profile and saves an edit", async () => {
        setSession({ id: 1 });
        const fetchMock = mockFetchJson({
            "/api/profile": { profile: { name: "Jamie Adult", email: "jamie@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } },
        });
        renderWithProviders(<ProfilePage />);

        // "required" adds a visually-hidden "*" to the label text, so match by substring.
        const nameInput = await screen.findByLabelText(/Full Name/);
        expect(nameInput).toHaveValue("Jamie Adult");
        expect(nameInput).not.toBeDisabled();
        expect(screen.getByText(/Printed on name badges exactly as typed/)).toBeInTheDocument();

        fireEvent.change(nameInput, { target: { value: "Jamie Updated" } });
        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Profile updated successfully!" })));
        expect(fetchMock).toHaveBeenCalledWith("/api/profile", expect.objectContaining({ method: "PATCH" }));
    });

    // The nickname an admin set while printing has to be visible and editable here —
    // it is the member's own name, not a back-office label.
    it("shows the nickname on file and saves an edit to it", async () => {
        setSession({ id: 1 });
        const fetchMock = mockFetchJson({
            "/api/profile": { profile: { name: "David Smith", nickname: "Dave", email: "d@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } },
        });
        renderWithProviders(<ProfilePage />);

        const nicknameInput = await screen.findByLabelText(/Nickname/);
        expect(nicknameInput).toHaveValue("Dave");

        fireEvent.change(nicknameInput, { target: { value: "Davey" } });
        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Profile updated successfully!" })));
        const [, patchOpts] = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
        expect(JSON.parse(patchOpts!.body as string)).toMatchObject({ nickname: "Davey" });
    });

    it("prefills the over-25 attestation and posts it without a DoB", async () => {
        setSession({ id: 3 });
        const fetchMock = mockFetchJson({
            "/api/profile": { profile: { name: "Pat Declared", email: "pat@example.com", phone: "555-555-3333", dateOfBirth: null, isDeclaredAdult: true } },
            "/api/household": { household: null },
        });
        renderWithProviders(<ProfilePage />);

        const over25 = await screen.findByLabelText("I am over 25");
        expect(over25).toBeChecked();
        await waitFor(() => expect(over25).toBeEnabled());
        // With the attestation on, the DoB field is hidden entirely.
        expect(screen.queryByLabelText("Date of Birth")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Profile updated successfully!" })));
        const [, patchOpts] = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
        expect(JSON.parse(patchOpts!.body as string)).toMatchObject({ over25: true, dob: null });
    });

    it("refreshes the session once someone with no age on file saves one", async () => {
        setSession({ id: 3, ageBand: "unknown" });
        mockFetchJson({
            "/api/profile": { profile: { name: "New Adult", email: "new@example.com", phone: "555-555-3333", dateOfBirth: null, isDeclaredAdult: false } },
            "/api/household": { household: { householdMembers: [{ id: 3, isHouseholdLead: false }] } },
        });
        renderWithProviders(<ProfilePage />);

        const over25 = await screen.findByLabelText("I am over 25");
        await waitFor(() => expect(over25).toBeEnabled());
        fireEvent.click(over25);
        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

        await waitFor(() => expect(useSession().update).toHaveBeenCalledTimes(1));
    });

    it("checking over-25 clears and hides the DoB field", async () => {
        setSession({ id: 4 });
        const fetchMock = mockFetchJson({
            "/api/profile": { profile: { name: "Sam Adult", email: "sam@example.com", phone: "555-555-4444", dateOfBirth: "1990-01-01" } },
            "/api/household": { household: null },
        });
        renderWithProviders(<ProfilePage />);

        expect(await screen.findByLabelText("Date of Birth")).toHaveValue("1990-01-01");
        await waitFor(() => expect(screen.getByLabelText("I am over 25")).toBeEnabled());
        fireEvent.click(screen.getByLabelText("I am over 25"));
        expect(screen.queryByLabelText("Date of Birth")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Profile updated successfully!" })));
        const [, patchOpts] = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
        expect(JSON.parse(patchOpts!.body as string)).toMatchObject({ over25: true, dob: null });
    });

    it("shows the load failure with a retry and no form to save when the load fails", async () => {
        setSession({ id: 1 });
        mockFetchJson({});
        renderWithProviders(<ProfilePage />);

        expect(await screen.findByText("Couldn't load your profile")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Save Profile" })).not.toBeInTheDocument();
        expect(screen.queryByLabelText(/Full Name/)).not.toBeInTheDocument();
    });

    it("shows the household load failure with a retry and keeps the age fields locked", async () => {
        setSession({ id: 1 });
        const fetchMock = mockFetchJson({
            "/api/profile": { profile: { name: "Jamie Adult", email: "jamie@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } },
        });
        renderWithProviders(<ProfilePage />);

        expect(await screen.findByText("Couldn't load your household details")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();
        expect(screen.getByLabelText("I am over 25")).toBeDisabled();
        expect(screen.getByLabelText("Date of Birth")).toBeDisabled();
        expect(screen.queryByText(AGE_LEAD_ONLY_REFUSAL)).not.toBeInTheDocument();
        expect(screen.getByLabelText(/Full Name/)).toBeEnabled();

        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
        await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
        const [, patchOpts] = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
        const body = JSON.parse(patchOpts!.body as string);
        expect(body).not.toHaveProperty("dob");
        expect(body).not.toHaveProperty("over25");
    });

    it("unlocks the age fields for a household lead", async () => {
        setSession({ id: 1 });
        mockFetchJson({
            "/api/profile": { profile: { name: "Jamie Adult", email: "jamie@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } },
            "/api/household": { household: { householdMembers: [{ id: 1, isHouseholdLead: true }, { id: 2, isHouseholdLead: false }] } },
        });
        renderWithProviders(<ProfilePage />);

        await waitFor(() => expect(screen.getByLabelText("I am over 25")).toBeEnabled());
        expect(screen.getByLabelText("Date of Birth")).toBeEnabled();
        expect(screen.queryByText(AGE_LEAD_ONLY_REFUSAL)).not.toBeInTheDocument();
    });

    it("locks the age fields with the lead-only refusal for a non-lead", async () => {
        setSession({ id: 2 });
        mockFetchJson({
            "/api/profile": { profile: { name: "Alex Member", email: "alex@example.com", phone: "555-555-5555", dateOfBirth: "1990-01-01" } },
            "/api/household": { household: { householdMembers: [{ id: 1, isHouseholdLead: true }, { id: 2, isHouseholdLead: false }] } },
        });
        renderWithProviders(<ProfilePage />);

        expect(await screen.findByText(AGE_LEAD_ONLY_REFUSAL)).toBeInTheDocument();
        expect(screen.getByLabelText("I am over 25")).toBeDisabled();
        expect(screen.getByLabelText("Date of Birth")).toBeDisabled();
    });

    it("keeps what the person typed when the save's refetch brings other values", async () => {
        setSession({ id: 1 });
        let profileLoads = 0;
        const fetchMock = mockFetchJson({
            "/api/profile": () => {
                profileLoads += 1;
                return { profile: { name: profileLoads === 1 ? "Jamie Adult" : "Changed Elsewhere", email: "jamie@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } };
            },
        });
        renderWithProviders(<ProfilePage />);

        const nameInput = await screen.findByLabelText(/Full Name/);
        fireEvent.change(nameInput, { target: { value: "Typed While Saving" } });
        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Profile updated successfully!" })));
        await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => String(url).includes("/api/profile") && !init?.method).length).toBeGreaterThan(1));
        expect(screen.getByLabelText(/Full Name/)).toHaveValue("Typed While Saving");
    });

    it("locks the form as read-only for a youth", async () => {
        setSession({ id: 2 });
        mockFetchJson({
            "/api/profile": { profile: { name: "Kid One", email: "kid@example.com", phone: "555-555-2222", dateOfBirth: "2020-01-01" } },
        });
        renderWithProviders(<ProfilePage />);

        expect(await screen.findByLabelText(/Full Name/)).toBeDisabled();
        expect(screen.queryByRole("button", { name: "Save Profile" })).not.toBeInTheDocument();
    });

    it("blocks Save, and keeps the fields open, while an adult's typed date is under 18", async () => {
        setSession({ id: 1 });
        const fetchMock = mockFetchJson({
            "/api/profile": { profile: { name: "Jamie Adult", email: "jamie@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } },
            "/api/household": { household: null },
        });
        renderWithProviders(<ProfilePage />);

        const dob = await screen.findByLabelText("Date of Birth");
        await waitFor(() => expect(dob).toBeEnabled());
        const save = screen.getByRole("button", { name: "Save Profile" });

        fireEvent.change(dob, { target: { value: "2020-01-01" } });
        expect(screen.getByText(/This date is under 18 years ago/)).toBeInTheDocument();
        expect(save).toBeDisabled();
        expect(screen.getByLabelText(/Full Name/)).toBeEnabled();
        expect(dob).toBeEnabled();

        fireEvent.change(dob, { target: { value: "1991-01-01" } });
        expect(screen.queryByText(/This date is under 18 years ago/)).not.toBeInTheDocument();
        fireEvent.click(save);
        await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Profile updated successfully!" })));
        const [, patchOpts] = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
        expect(JSON.parse(patchOpts!.body as string)).toMatchObject({ dob: "1991-01-01", over25: false });
    });

    it("clears the under-18 error when over 25 is ticked", async () => {
        setSession({ id: 1 });
        mockFetchJson({
            "/api/profile": { profile: { name: "Jamie Adult", email: "jamie@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } },
            "/api/household": { household: null },
        });
        renderWithProviders(<ProfilePage />);

        const dob = await screen.findByLabelText("Date of Birth");
        await waitFor(() => expect(dob).toBeEnabled());
        fireEvent.change(dob, { target: { value: "2020-01-01" } });
        expect(screen.getByRole("button", { name: "Save Profile" })).toBeDisabled();

        fireEvent.click(screen.getByLabelText("I am over 25"));
        expect(screen.queryByText(/This date is under 18 years ago/)).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Save Profile" })).toBeEnabled();
    });

    it.each([
        ["Board <board@example.org>", "This is the address you sign in with. To change it, email the board at board@example.org."],
        [null, "This is the address you sign in with. To change it, contact the board."],
    ])("locks the email with how-to-change help (reply-to %p)", async (boardReplyTo, help) => {
        setSession({ id: 1 });
        mockFetchJson({
            "/api/profile": { profile: { name: "Jamie Adult", email: "jamie@example.com", phone: "555-555-1111", dateOfBirth: "1990-01-01" } },
            "/api/household": { household: null, boardReplyTo },
        });
        renderWithProviders(<ProfilePage />);

        expect(await screen.findByLabelText("Email Address")).toBeDisabled();
        expect(await screen.findByText(help)).toBeInTheDocument();
    });

    it("shows a bad phone on its box and saves only once it is fixed, even when it was already on file", async () => {
        setSession({ id: 1 });
        const fetchMock = mockFetchJson({
            "/api/profile": { profile: { name: "Jamie Adult", email: "jamie@example.com", phone: "555-1111", dateOfBirth: "1990-01-01" } },
        });
        renderWithProviders(<ProfilePage />);
        const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");

        const phone = await screen.findByLabelText(/Phone Number/);
        expect(screen.queryByText(PHONE_ERROR)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
        expect(await screen.findByText(PHONE_ERROR)).toBeInTheDocument();
        expect(patches()).toHaveLength(0);

        fireEvent.change(phone, { target: { value: "(555) 123-4567" } });
        expect(screen.queryByText(PHONE_ERROR)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
        await waitFor(() => expect(patches()).toHaveLength(1));
        expect(JSON.parse(patches()[0][1]!.body as string)).toMatchObject({ phone: "(555) 123-4567" });
    });
});
