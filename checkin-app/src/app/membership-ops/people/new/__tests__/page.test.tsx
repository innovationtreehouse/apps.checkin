// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, setSession, setSearchParams, resetRtl, router } from "@/test-helpers/rtl";
import { notifications } from "@mantine/notifications";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import { TREEHOUSE_SIGN_IN_REFUSAL } from "@/lib/household/treehouseAccount";
import NewParticipantPage from "../page";

beforeEach(() => { resetRtl(); (notifications.show as jest.Mock).mockClear(); });

const household = { id: 9, name: "The Does", householdMembers: [{ id: 1, name: "Jane Doe", email: null }, { id: 2, name: null, email: "john@example.com" }] };
const emptyHousehold = { id: 8, name: "", householdMembers: [] };

describe("membership-ops/people/new page", () => {
  it("renders the registration form", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);

    expect(await screen.findByText("Register New User")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeDisabled();
    expect(screen.getByText(/Printed on name badges exactly as typed/)).toBeInTheDocument();
  });

  it("submits a new adult participant", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/membership-ops/people": { participant: { email: "jane@example.com" } },
    });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Jane Doe" } });
    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "jane@example.com" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    const submitBtn = screen.getByRole("button", { name: "Create Participant" });
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/people",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            name: "Jane Doe",
            email: "jane@example.com",
            parentEmail: null,
            parentName: null,
            dob: null,
            over25: true,
            householdId: null,
          }),
        }),
      ),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Participant Jane Doe successfully!" })));
  });

  it("needs a date of birth or the over-25 box before it submits", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Jane Doe" } });
    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "jane@example.com" } });
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeDisabled();

    fireEvent.click(screen.getByLabelText("Individual is over 25"));
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeEnabled();
    expect(screen.queryByLabelText("Date of Birth")).not.toBeInTheDocument();
  });

  it("offers a sysadmin off the Board no age to come", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");
    expect(screen.queryByLabelText(/to come/)).not.toBeInTheDocument();
  });

  it("submits a Board member's child with the birthdate to come, and a new parent with the age to come", async () => {
    setSession({ id: 1, isBoardMember: true });
    const fetchMock = mockFetchJson({ "/api/membership-ops/people": { participant: { email: null } } });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Kid Name" } });
    fireEvent.click(screen.getByLabelText("Child, birthdate to come"));
    expect(screen.queryByLabelText("Date of Birth")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Parent \/ Guardian Google Email/), { target: { value: "parent@example.com" } });
    fireEvent.change(screen.getByPlaceholderText("e.g. John Doe"), { target: { value: "Parent Name" } });
    fireEvent.click(screen.getByLabelText("Parent / guardian is an adult, exact age to come"));
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/people", expect.objectContaining({
      body: JSON.stringify({
        name: "Kid Name", email: null, parentEmail: "parent@example.com", parentName: "Parent Name", parentDob: null, parentOver25: false,
        parentAgeToCome: "ADULT", dob: null, over25: false, ageToCome: "CHILD", householdId: null,
      }),
    })));
  });

  it("requires a parent email once a student DOB is entered", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "2015-01-01" } });

    expect(await screen.findByText("Student Detected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeDisabled();
  });

  it("prefills the household from a deep-linked householdId", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("householdId=5");
    mockFetchJson({
      "/api/membership-ops/households?id=5": { household: { id: 5, name: "The Smiths" } },
    });
    renderWithProviders(<NewParticipantPage />);

    expect(await screen.findByDisplayValue("The Smiths")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "← Households" })).toHaveAttribute("href", "/membership-ops/households");
  });

  it("keeps the generic back link when not deep-linked from a household", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);

    await screen.findByText("Register New User");
    expect(screen.getByRole("link", { name: "← Membership Ops" })).toHaveAttribute("href", "/membership-ops");
  });

  it("redirects a caller without sysadmin/board-member role, and shows a loader while resolving", () => {
    setSession(null, "loading");
    renderWithProviders(<NewParticipantPage />);
    expect(screen.queryByText("Register New User")).not.toBeInTheDocument();

    setSession({ id: 1 });
    renderWithProviders(<NewParticipantPage />);
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("falls back to a numbered household label when the deep-linked household has no name", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("householdId=8");
    mockFetchJson({ "/api/membership-ops/households?id=8": { household: emptyHousehold } });
    renderWithProviders(<NewParticipantPage />);

    expect(await screen.findByDisplayValue("Household #8")).toBeInTheDocument();
  });

  it("keeps the deep-linked household filled after a save, for the next person", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("householdId=8");
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households?id=8": { household: emptyHousehold },
      "/api/membership-ops/people": { participant: { email: null } },
    });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByDisplayValue("Household #8");

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "First Kid" } });
    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "2015-01-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Participant First Kid successfully!" })));
    expect(screen.getByDisplayValue("Household #8")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/people", expect.objectContaining({ method: "POST" }));
  });

  it("leaves the deep-linked household cleared once staff clear it", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("householdId=8");
    mockFetchJson({ "/api/membership-ops/households?id=8": { household: emptyHousehold } });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByDisplayValue("Household #8");

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));

    expect(screen.queryByDisplayValue("Household #8")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Search households...")).toHaveValue("");
  });

  it("says so and leaves the household unset when the deep-link lookup fails", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("householdId=404");
    mockFetchJson({}); // unmatched -> 404, res.ok false
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");
    expect(await screen.findByText("Couldn't load the linked household")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Search households...")).toHaveValue("");
  });

  it("leaves the household unset when the deep-link lookup returns no household", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("householdId=204");
    mockFetchJson({ "/api/membership-ops/households?id=204": {} }); // ok, but no `household`
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");
    expect(screen.getByPlaceholderText("Search households...")).toHaveValue("");
  });

  it("searches, selects, and clears a household", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/membership-ops/households": { households: [household] } });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByPlaceholderText("Search households..."), { target: { value: "Does" } });
    fireEvent.click(await screen.findByText("The Does", { exact: false }));
    expect(screen.getByDisplayValue("The Does")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByDisplayValue("The Does")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/already a paid member/)).not.toBeInTheDocument();
  });

  it("requires a name before allowing submit", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "jane@example.com" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "  " } });
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Jane Doe" } });
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeEnabled();
  });

  it("submits an adult assigned to a household", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households": { households: [household] },
      "/api/membership-ops/people": { participant: { email: "member@example.com" } },
    });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Household Member" } });
    fireEvent.change(screen.getByPlaceholderText("Search households..."), { target: { value: "Does" } });
    fireEvent.click(await screen.findByText("The Does", { exact: false }));
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/people",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            name: "Household Member", email: null, parentEmail: null, parentName: null, dob: null, over25: true, householdId: 9,
          }),
        }),
      ),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Participant Household Member successfully!" })));
  });

  it("submits a student with a parent email and no household", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/membership-ops/people": { participant: { email: "kid@example.com" } },
    });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");

    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Kid Name" } });
    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "2015-01-01" } });
    await screen.findByText("Student Detected");
    fireEvent.change(screen.getByLabelText(/Parent \/ Guardian Google Email/), { target: { value: "parent@example.com" } });
    fireEvent.change(screen.getByPlaceholderText("e.g. John Doe"), { target: { value: "Parent Name" } });
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Parent / guardian is over 25"));
    expect(screen.queryByLabelText(/already a paid member/)).not.toBeInTheDocument();

    const submitBtn = screen.getByRole("button", { name: "Create Participant" });
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/people",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            name: "Kid Name", email: null, parentEmail: "parent@example.com", parentName: "Parent Name", parentDob: null, parentOver25: true, dob: "2015-01-01", over25: false, householdId: null,
          }),
        }),
      ),
    );
  });

  const parentEmailField = () => screen.queryByLabelText(/Parent \/ Guardian Google Email/);
  const picker = () => screen.queryByPlaceholderText("Search households...");
  const PARENT_LINE = /joins their parent or guardian's household/;
  const HOUSEHOLD_LINE = /joins the household chosen here/;

  async function enterChild() {
    await screen.findByText("Register New User");
    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Kid Name" } });
    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "2015-01-01" } });
  }

  function enterParent() {
    fireEvent.change(parentEmailField()!, { target: { value: "parent@example.com" } });
    fireEvent.change(screen.getByPlaceholderText("e.g. John Doe"), { target: { value: "Parent Name" } });
    fireEvent.click(screen.getByLabelText("Parent / guardian is over 25"));
  }

  async function pickHousehold() {
    fireEvent.change(picker()!, { target: { value: "Does" } });
    fireEvent.click(await screen.findByText("The Does", { exact: false }));
  }

  it("hides the parent fields once a household is chosen, sends none, and brings them back when it is cleared", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households": { households: [household] },
      "/api/membership-ops/people": { participant: { email: null } },
    });
    renderWithProviders(<NewParticipantPage />);
    await enterChild();
    expect(parentEmailField()).toBeInTheDocument();

    await pickHousehold();
    expect(parentEmailField()).not.toBeInTheDocument();
    expect(screen.getByText(HOUSEHOLD_LINE)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(parentEmailField()).toBeInTheDocument();
    expect(screen.queryByText(HOUSEHOLD_LINE)).not.toBeInTheDocument();

    await pickHousehold();
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/people", expect.objectContaining({
      body: JSON.stringify({ name: "Kid Name", email: null, parentEmail: null, parentName: null, dob: "2015-01-01", over25: false, householdId: 9 }),
    })));
  });

  it("hides the household picker while a parent's email counts, and brings it back when the email is cleared", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);
    await enterChild();
    expect(picker()).toBeInTheDocument();

    enterParent();
    expect(picker()).not.toBeInTheDocument();
    expect(screen.getByText(PARENT_LINE)).toBeInTheDocument();

    fireEvent.change(parentEmailField()!, { target: { value: "" } });
    expect(picker()).toBeInTheDocument();
    expect(screen.queryByText(PARENT_LINE)).not.toBeInTheDocument();
  });

  it("offers the picker again when the person stops being under 18, and sends only the household picked there", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households": { households: [household] },
      "/api/membership-ops/people": { participant: { email: null } },
    });
    renderWithProviders(<NewParticipantPage />);
    await enterChild();
    enterParent();

    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "1980-01-01" } });
    await pickHousehold();
    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "2015-01-01" } });
    expect(parentEmailField()).not.toBeInTheDocument();
    expect(screen.getByDisplayValue("The Does")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/people", expect.objectContaining({
      body: JSON.stringify({ name: "Kid Name", email: null, parentEmail: null, parentName: null, dob: "2015-01-01", over25: false, householdId: 9 }),
    })));
  });

  it("fills in the linked household for a child, with no parent fields", async () => {
    setSession({ id: 1, isSysadmin: true });
    setSearchParams("householdId=5");
    mockFetchJson({ "/api/membership-ops/households?id=5": { household: { id: 5, name: "The Smiths" } } });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByDisplayValue("The Smiths");
    await enterChild();

    expect(parentEmailField()).not.toBeInTheDocument();
    expect(screen.getByDisplayValue("The Smiths")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create Participant" })).toBeEnabled();
  });

  it("shows a refusal of the parent's email on its field until the email changes", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);
    await enterChild();
    enterParent();

    const body = { error: "Refused parent email.", fields: ["parentEmail"] };
    global.fetch = jest.fn(async () => ({ ok: false, status: 409, json: async () => body, text: async () => JSON.stringify(body) })) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    expect(await screen.findByText("Refused parent email.")).toBeInTheDocument();
    expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ color: "red" }));

    fireEvent.change(parentEmailField()!, { target: { value: "other@example.com" } });
    expect(screen.queryByText("Refused parent email.")).not.toBeInTheDocument();
  });

  it("clears a refusal of the parent's email when the participant's email changes", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({});
    renderWithProviders(<NewParticipantPage />);
    await enterChild();
    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "parent@example.com" } });
    enterParent();

    const body = { error: "They can't share an email.", fields: ["parentEmail"] };
    global.fetch = jest.fn(async () => ({ ok: false, status: 400, json: async () => body, text: async () => JSON.stringify(body) })) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    expect(await screen.findByText("They can't share an email.")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "" } });
    expect(screen.queryByText("They can't share an email.")).not.toBeInTheDocument();
  });

  it("shows a server error message, then a network-error message, on submit failure", async () => {
    setSession({ id: 1, isSysadmin: true });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");
    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Jane Doe" } });
    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "jane@example.com" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    const refusal = (body: unknown) => jest.fn(async () => ({ ok: false, status: 409, json: async () => body, text: async () => JSON.stringify(body) })) as unknown as typeof fetch;
    global.fetch = refusal({ error: "Household not found." });
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ color: "red", message: "Household not found.", autoClose: false })));
    expect(screen.queryByText("Household not found.")).not.toBeInTheDocument();

    global.fetch = jest.fn(() => Promise.reject(new Error("net"))) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false })));
  });

  it.each([
    ["a duplicate", "A participant with this email already exists"],
    ["an address on the organization's sign-in domain", TREEHOUSE_SIGN_IN_REFUSAL],
  ])("shows the server's reason beside the email when it refuses %s", async (_case, reason) => {
    setSession({ id: 1, isSysadmin: true });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");
    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Jane Doe" } });
    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "jane@example.com" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    const body = { error: reason, fields: ["email"] };
    global.fetch = jest.fn(async () => ({ ok: false, status: 409, json: async () => body, text: async () => JSON.stringify(body) })) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    await waitFor(() => expect(screen.getByPlaceholderText("jane.doe@example.com")).toHaveAccessibleDescription(expect.stringContaining(reason)));
    expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ color: "red" }));
  });

  it("shows both emails the server would refuse on their boxes, and saves once they are fixed", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/membership-ops/people": { participant: { email: null } } });
    renderWithProviders(<NewParticipantPage />);
    await screen.findByText("Register New User");
    const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Kid Name" } });
    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "2015-01-01" } });
    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "kid@localhost" } });
    fireEvent.change(screen.getByPlaceholderText("parent@example.com"), { target: { value: "parent@localhost" } });
    fireEvent.change(screen.getByPlaceholderText("e.g. John Doe"), { target: { value: "Parent Name" } });
    fireEvent.click(screen.getByLabelText("Parent / guardian is over 25"));

    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    expect(await screen.findByText("Invalid email format")).toBeInTheDocument();
    expect(screen.getByText("Invalid parent email format")).toBeInTheDocument();
    expect(posts()).toHaveLength(0);

    fireEvent.change(screen.getByPlaceholderText("jane.doe@example.com"), { target: { value: "" } });
    fireEvent.change(screen.getByPlaceholderText("parent@example.com"), { target: { value: "parent@example.com " } });
    fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0][1]?.body))).toMatchObject({ email: null, parentEmail: "parent@example.com" });
  });

  describe("a name already in the household", () => {
    const WARNING = "Already in this household with this name: Kid Name (#41).";
    const warning = () => screen.queryByText(WARNING);
    let posts: Record<string, unknown>[];

    /** The server asks about the name until the save acknowledges it. */
    function askUntilAcknowledged() {
      posts = [];
      global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
        let body: unknown = { households: [household] };
        let status = 200;
        if (init?.method === "POST") {
          const sent = JSON.parse(String(init.body));
          posts.push(sent);
          status = sent.acknowledgeSameName ? 200 : 409;
          body = sent.acknowledgeSameName ? { participant: { email: null }, warning: null } : { error: WARNING, code: SAME_NAME_CODE };
        }
        return { ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) };
      }) as unknown as typeof fetch;
    }

    const submit = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create Participant" }));
      expect(await screen.findByText(WARNING)).toBeInTheDocument();
    };

    beforeEach(async () => {
      setSession({ id: 1, isSysadmin: true });
      askUntilAcknowledged();
      renderWithProviders(<NewParticipantPage />);
      await enterChild();
    });

    it("shows the warning, keeps what was typed, and adds them on Add a new person anyway", async () => {
      enterParent();
      await submit();
      expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ color: "red" }));
      expect(screen.getByPlaceholderText("e.g. Jane Doe")).toHaveValue("Kid Name");
      expect(screen.getByLabelText("Date of Birth")).toHaveValue("2015-01-01");
      expect(parentEmailField()).toHaveValue("parent@example.com");
      expect(posts[0]).not.toHaveProperty("acknowledgeSameName");

      fireEvent.click(screen.getByRole("button", { name: "Add a new person anyway" }));
      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Participant Kid Name successfully!" })));
      expect(posts[1]).toEqual({ ...posts[0], acknowledgeSameName: true });
      expect(warning()).not.toBeInTheDocument();
    });

    it("clears the warning when the name or the parent's email changes", async () => {
      enterParent();
      await submit();
      fireEvent.change(screen.getByPlaceholderText("e.g. Jane Doe"), { target: { value: "Other Kid" } });
      expect(warning()).not.toBeInTheDocument();

      await submit();
      fireEvent.change(parentEmailField()!, { target: { value: "other@example.com" } });
      expect(warning()).not.toBeInTheDocument();
    });

    it("clears the warning when the household changes", async () => {
      await pickHousehold();
      await submit();
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
      expect(warning()).not.toBeInTheDocument();
    });
  });
});
