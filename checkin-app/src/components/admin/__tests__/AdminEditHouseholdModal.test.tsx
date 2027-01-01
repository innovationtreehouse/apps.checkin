type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
jest.mock("@mantine/modals", () => ({ modals: { openConfirmModal: jest.fn() } }));

import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { modals } from "@mantine/modals";
import { renderWithProviders, mockFetchJson, resetRtl, setSession } from "@/test-helpers/rtl";
import { AdminEditHouseholdModal, isFormDirty } from "../AdminEditHouseholdModal";

const base = { name: "Smith", line1: "1 Main", line2: "", city: "Austin", state: "TX", postalCode: "78701", emergencyContactName: "Jo", emergencyContactPhone: "5550000", emergencyContactEmail: "", memberSince: "2020-01-15", isVolunteerFamily: false };

describe("isFormDirty", () => {
  it("is false when snapshots match", () => {
    expect(isFormDirty(base, { ...base })).toBe(false);
  });

  it("is true when any field differs", () => {
    expect(isFormDirty(base, { ...base, name: "Jones" })).toBe(true);
    expect(isFormDirty(base, { ...base, emergencyContactPhone: "5551111" })).toBe(true);
    expect(isFormDirty(base, { ...base, memberSince: "2021-06-01" })).toBe(true);
    expect(isFormDirty(base, { ...base, isVolunteerFamily: true })).toBe(true);
  });
});

const household = {
  id: 55,
  name: "Smith Family",
  line1: "1 Main St",
  line2: "Apt 2",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  emergencyContactName: "Jo Smith",
  emergencyContactPhone: "555-123-4567",
  emergencyContactEmail: "jo@example.com",
  householdMembers: [
    { id: 1, name: "Kid A", email: "kid@example.com" },
    { id: 2, name: null, email: null },
  ],
  householdLeads: [{ personId: 1 }, { personId: 2 }],
};

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
});

describe("AdminEditHouseholdModal", () => {
  it("does nothing while closed or without a household id", () => {
    const fetchMock = mockFetchJson({});
    renderWithProviders(<AdminEditHouseholdModal householdId={null} opened={true} onClose={jest.fn()} />);
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={false} onClose={jest.fn()} />);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a loading spinner while the household is in flight", async () => {
    let resolveFetch!: (v: unknown) => void;
    global.fetch = jest.fn(() => new Promise((resolve) => { resolveFetch = resolve; })) as unknown as typeof fetch;
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);

    // Modal content renders into a portal (outside the render() container), and
    // mounts on a transition tick, not synchronously.
    await waitFor(() => expect(document.querySelector(".mantine-Loader-root")).toBeInTheDocument());
    expect(screen.queryByLabelText("Household Name")).not.toBeInTheDocument();

    resolveFetch({ ok: true, status: 200, json: async () => ({ household }), text: async () => JSON.stringify({ household }) });
    expect(await screen.findByDisplayValue("Smith Family")).toBeInTheDocument();
  });

  it("loads and lets every field be edited, then saves as admin", async () => {
    const onSaved = jest.fn();
    const onClose = jest.fn();
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households?id=55": { household },
      "/api/membership-ops/households/55": { household: { ...household, name: "Smith Fam" } },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={onClose} onSaved={onSaved} />);

    expect(await screen.findByDisplayValue("Smith Family")).toBeInTheDocument();
    expect(screen.getByText("Edit Household Info — Smith Family")).toBeInTheDocument();
    expect(screen.getByText("Kid A")).toBeInTheDocument();
    expect(screen.getByText("kid@example.com")).toBeInTheDocument();
    expect(screen.getByText("#2")).toBeInTheDocument(); // name fallback for the null-named lead

    fireEvent.change(screen.getByLabelText("Household Name"), { target: { value: "Smith Fam" } });
    fireEvent.change(screen.getByLabelText("Street Address"), { target: { value: "2 Main St" } });
    fireEvent.change(screen.getByLabelText("Apt / Suite (optional)"), { target: { value: "Apt 3" } });
    fireEvent.change(screen.getByLabelText("City"), { target: { value: "Round Rock" } });
    fireEvent.change(screen.getByLabelText("State"), { target: { value: "TX" } });
    fireEvent.change(screen.getByLabelText("ZIP"), { target: { value: "78664" } });
    fireEvent.change(screen.getByLabelText("Emergency Contact Name"), { target: { value: "Jo S." } });
    fireEvent.change(screen.getByLabelText("Emergency Contact Phone"), { target: { value: "5559999999" } });

    // Admin-power notice is inline; save is a single orange button.
    expect(screen.getByText(/editing/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/households/55", expect.objectContaining({ method: "PATCH" })),
    );
    const [, patchOpts] = fetchMock.mock.calls.find(([, opts]) => opts?.method === "PATCH")!;
    expect(JSON.parse(patchOpts!.body as string)).toEqual(
      expect.objectContaining({ name: "Smith Fam", line1: "2 Main St", city: "Round Rock", postalCode: "78664" }),
    );

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Household updated." })));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ name: "Smith Fam" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("shows an inline phone error and blocks save until fixed", async () => {
    const fetchMock = mockFetchJson({ "/api/membership-ops/households?id=55": { household } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    fetchMock.mockClear();
    fireEvent.change(screen.getByLabelText("Emergency Contact Phone"), { target: { value: "555" } });
    expect(screen.getByText("Enter a valid 10-digit US phone number.")).toBeInTheDocument();

    const save = screen.getByRole("button", { name: "Save Changes — As Admin" });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(fetchMock).not.toHaveBeenCalledWith("/api/membership-ops/households/55", expect.anything());
  });

  it.each([["a new email", "ben@example.com"], ["an emptied email", ""]])("prefills the contact's email and saves %s", async (_label, email) => {
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households?id=55": { household },
      "/api/membership-ops/households/55": { household },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    fireEvent.change(await screen.findByDisplayValue("jo@example.com"), { target: { value: email } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, opts]) => opts?.method === "PATCH")).toBe(true));
    const [, patchOpts] = fetchMock.mock.calls.find(([, opts]) => opts?.method === "PATCH")!;
    expect(JSON.parse(patchOpts!.body as string)).toMatchObject({ emergencyContactEmail: email });
  });

  it("shows an inline email error and blocks save until fixed", async () => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    const email = await screen.findByLabelText("Emergency Contact Email (optional)");
    const save = screen.getByRole("button", { name: "Save Changes — As Admin" });

    fireEvent.change(email, { target: { value: "ben@example" } });
    expect(screen.getByText("Enter a valid email address.")).toBeInTheDocument();
    expect(save).toBeDisabled();

    fireEvent.change(email, { target: { value: "ben@example.com" } });
    expect(save).toBeEnabled();
  });

  it("doesn't block Save over a malformed email already on file", async () => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household: { ...household, emergencyContactEmail: "jo@example" } } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    const email = await screen.findByDisplayValue("jo@example");
    const save = screen.getByRole("button", { name: "Save Changes — As Admin" });
    expect(save).toBeEnabled();

    fireEvent.change(email, { target: { value: "ben@example" } });
    expect(save).toBeDisabled();
  });

  it("prompts before discarding unsaved edits, and closes directly when nothing changed", async () => {
    const onClose = jest.fn();
    mockFetchJson({ "/api/membership-ops/households?id=55": { household } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={onClose} />);
    await screen.findByDisplayValue("Smith Family");

    const openConfirmModal = modals.openConfirmModal as jest.Mock;

    // Not dirty -> closes without prompting.
    openConfirmModal.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(openConfirmModal).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("Household Name"), { target: { value: "Changed" } });

    // Dirty -> confirm modal opens; cancelling ("Keep editing") never fires onConfirm.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(openConfirmModal).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1); // still just the earlier call — no confirm yet

    // Confirming ("Discard") invokes the modal's onConfirm, which calls onClose.
    openConfirmModal.mock.calls[0][0].onConfirm();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("shows the load error with Retry, and no form or Save, when the household fails to load", async () => {
    mockFetchJson({});
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);

    expect(await screen.findByText("Couldn't load this household")).toBeInTheDocument();
    expect(screen.queryByLabelText("Household Name")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save Changes — As Admin" })).not.toBeInTheDocument();

    mockFetchJson({ "/api/membership-ops/households?id=55": { household } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByDisplayValue("Smith Family")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Changes — As Admin" })).toBeEnabled();
  });

  it("holds the form until this opening's own read answers, even with an older read cached", async () => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household } });
    const earlier = renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");
    earlier.unmount();

    let resolveFetch!: (v: unknown) => void;
    global.fetch = jest.fn(() => new Promise((resolve) => { resolveFetch = resolve; })) as unknown as typeof fetch;
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);

    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByLabelText("Household Name")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save Changes — As Admin" })).not.toBeInTheDocument();

    const renamed = { household: { ...household, name: "Smith Renamed" } };
    resolveFetch({ ok: true, status: 200, json: async () => renamed, text: async () => JSON.stringify(renamed) });
    expect(await screen.findByDisplayValue("Smith Renamed")).toBeInTheDocument();
  });

  it("says the household no longer exists, with no form or Save, when the read finds none", async () => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household: null } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);

    expect(await screen.findByText("This household no longer exists.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Household Name")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save Changes — As Admin" })).not.toBeInTheDocument();
  });

  it("shows a server error message, then a network-error message, when saving fails", async () => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    global.fetch = jest.fn(async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: "Name taken." }) })) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Name taken.", autoClose: false })));
    // The modal stays open on failure (only success calls onClose).
    expect(screen.getByText(/Edit Household Info/)).toBeInTheDocument();

    global.fetch = jest.fn(() => Promise.reject(new Error("boom"))) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false })));
  });

  it("removes a lead (reloading after success) and blocks removing the last lead", async () => {
    mockFetchJson({
      "/api/membership-ops/households?id=55": { household },
      "/api/household/lead": { ok: true },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    const removeButtons = screen.getAllByRole("button", { name: "Remove lead" });
    expect(removeButtons).toHaveLength(2);
    expect(removeButtons[0]).toBeEnabled();

    const reduced = { ...household, householdLeads: [{ personId: 2 }] };
    const fetchMock = mockFetchJson({
      "/api/household/lead": { ok: true },
      "/api/membership-ops/households?id=55": { household: reduced },
    });
    fireEvent.click(removeButtons[0]);
    const dialog = await screen.findByRole("dialog", { name: "Remove this lead?" });
    expect(dialog).toHaveTextContent("Kid A stays in Smith Family but can no longer manage it as a lead.");
    expect(dialog).toHaveTextContent("They can't be made a lead again as things stand");
    expect(fetchMock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: "DELETE" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove lead" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/household/lead",
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ personId: 1 }) }),
      ),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Lead removed." })));

    // Now down to a single lead: the last remaining Remove-lead button is disabled
    // and the "must keep at least one lead" copy shows.
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Remove lead" })).toHaveLength(1));
    const last = screen.getByRole("button", { name: "Remove lead" });
    expect(last).toBeDisabled();
    expect(last).toHaveAccessibleDescription("A household must keep at least one lead.");
    expect(screen.getByTitle("Can't remove the last lead")).toContainElement(last);
  });

  it.each([
    ["ACTIVE", "You can make them a lead again here."],
    ["DENIED", "They can't be made a lead again as things stand"],
  ])("says whether an adult lead of a household with %s membership can be put back", async (status, text) => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household: {
      ...household,
      orgMembership: { status, memberSince: null },
      householdMembers: [
        { id: 1, name: "Lead Adult", email: "lead@example.com", dateOfBirth: "1985-01-01" },
        { id: 2, name: "Other Adult", email: "adult@example.com", dateOfBirth: "1990-01-01" },
      ],
    } } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    fireEvent.click(screen.getAllByRole("button", { name: "Remove lead" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "Remove this lead?" });
    expect(dialog).toHaveTextContent("Lead Adult stays in Smith Family");
    expect(dialog).toHaveTextContent(text);
  });

  it("promotes a non-lead adult to lead, excluding youth and existing leads", async () => {
    // One lead (adult), one promotable adult, one youth. Only the promotable
    // adult gets a Make-lead button; youth is excluded, the lead has Remove.
    const oneLady = {
      ...household,
      householdLeads: [{ personId: 1 }],
      householdMembers: [
        { id: 1, name: "Lead Adult", email: "lead@example.com", dateOfBirth: "1985-01-01" },
        { id: 2, name: "Other Adult", email: "adult@example.com", dateOfBirth: "1990-01-01" },
        { id: 3, name: "A Kid", email: null, dateOfBirth: "2015-01-01" },
      ],
    };
    const promoted = { ...oneLady, householdLeads: [{ personId: 1 }, { personId: 2 }] };
    mockFetchJson({
      "/api/membership-ops/households?id=55": { household: oneLady },
      "/api/household/lead": { ok: true },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    const makeLeadButtons = screen.getAllByRole("button", { name: "Make lead" });
    expect(makeLeadButtons).toHaveLength(1); // Other Adult only — not the youth, not the lead
    expect(screen.getByText("Other Adult")).toBeInTheDocument();
    expect(screen.queryByText("A Kid")).not.toBeInTheDocument();

    // After a successful promote the reload shows both leads and no Make-lead button (cap of 2).
    const fetchMock = mockFetchJson({
      "/api/household/lead": { ok: true },
      "/api/membership-ops/households?id=55": { household: promoted },
    });
    fireEvent.click(makeLeadButtons[0]);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/household/lead",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ personId: 2 }) }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Make lead" })).not.toBeInTheDocument());
  });

  it("offers Make lead to a declared adult but not to a member with no age on file", async () => {
    mockFetchJson({
      "/api/membership-ops/households?id=55": {
        household: {
          ...household,
          householdLeads: [{ personId: 1 }],
          householdMembers: [
            { id: 1, name: "Lead Adult", email: "lead@example.com", dateOfBirth: "1985-01-01" },
            { id: 2, name: "Declared Adult", email: null, dateOfBirth: null, isDeclaredAdult: true },
            { id: 3, name: "Unknown Age", email: null, dateOfBirth: null, isDeclaredAdult: false },
          ],
        },
      },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    expect(screen.getAllByRole("button", { name: "Make lead" })).toHaveLength(1);
    expect(screen.getByText("Declared Adult")).toBeInTheDocument();
    expect(screen.queryByText("Unknown Age")).not.toBeInTheDocument();
  });

  it("shows a failure notification, and a network-error notification, when removing a lead", async () => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    global.fetch = jest.fn(async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: "Cannot remove." }) })) as unknown as typeof fetch;
    fireEvent.click(screen.getAllByRole("button", { name: "Remove lead" })[0]);
    const confirm = within(await screen.findByRole("dialog", { name: "Remove this lead?" })).getByRole("button", { name: "Remove lead" });
    fireEvent.click(confirm);
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Cannot remove.", autoClose: false })));
    await waitFor(() => expect(confirm).toBeEnabled());

    global.fetch = jest.fn(() => Promise.reject(new Error("net"))) as unknown as typeof fetch;
    fireEvent.click(confirm);
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false })));
  });

  it("shows why a new lead was refused, and still offers to make them one", async () => {
    mockFetchJson({ "/api/membership-ops/households?id=55": { household: {
      ...household,
      householdLeads: [{ personId: 1 }],
      householdMembers: [
        { id: 1, name: "Lead Adult", email: "lead@example.com", dateOfBirth: "1985-01-01" },
        { id: 2, name: "Other Adult", email: "adult@example.com", dateOfBirth: "1990-01-01" },
      ],
    } } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    global.fetch = jest.fn(async () => ({ ok: false, status: 409, text: async () => JSON.stringify({ error: "Cannot make them a lead." }) })) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Make lead" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Cannot make them a lead.", autoClose: false })));
    await waitFor(() => expect(screen.getByRole("button", { name: "Make lead" })).toBeEnabled());
  });

  it("refuses a member-since date before the organization began, and saves once it is on or after that day", async () => {
    const withMembership = { ...household, orgMembership: { memberSince: "2024-01-15T00:00:00.000Z", isVolunteerFamily: false } };
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households?id=55": { household: withMembership },
      "/api/membership-ops/households/55": { household: withMembership },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
    const memberSince = await screen.findByLabelText("Treehouse Member since");
    const save = screen.getByRole("button", { name: "Save Changes — As Admin" });
    const patches = () => fetchMock.mock.calls.filter(([, opts]) => opts?.method === "PATCH");

    fireEvent.change(memberSince, { target: { value: "2023-10-31" } });
    fireEvent.click(save);
    expect(await screen.findByText("Treehouse Member since cannot be before Nov 1, 2023")).toBeInTheDocument();
    expect(patches()).toHaveLength(0);

    fireEvent.change(memberSince, { target: { value: "2023-11-01" } });
    expect(screen.queryByText("Treehouse Member since cannot be before Nov 1, 2023")).not.toBeInTheDocument();
    fireEvent.click(save);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(JSON.parse(String(patches()[0][1]?.body))).toMatchObject({ memberSince: "2023-11-01" });
  });

  it("toggles the volunteer-only flag and sends isVolunteerFamily in the PATCH body", async () => {
    const withMembership = { ...household, orgMembership: { memberSince: "2024-01-15T00:00:00.000Z", isVolunteerFamily: false } };
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households?id=55": { household: withMembership },
      "/api/membership-ops/households/55": { household: withMembership },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} onSaved={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    fireEvent.click(screen.getByText("Volunteer-only household"));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/households/55", expect.objectContaining({ method: "PATCH" })),
    );
    const [, patchOpts] = fetchMock.mock.calls.find(([, opts]) => opts?.method === "PATCH")!;
    expect(JSON.parse(patchOpts!.body as string)).toEqual(expect.objectContaining({ isVolunteerFamily: true }));
  });

  describe("controls the server refuses", () => {
    const LEADS_REASON = "You can't change your own household's leads — one of its leads, or someone outside your household, must.";
    const OWN_SWITCH_REASON = "You can't change this for your own household — someone outside your household must.";
    const DENIED_SWITCH_REASON = "This household has been denied membership, so this can't change.";
    const membership = { status: "ACTIVE", memberSince: "2024-01-15T00:00:00.000Z", isVolunteerFamily: true };
    const adult = (id: number, name: string) => ({ id, name, email: null, dateOfBirth: "1985-01-01" });
    const twoLeads = { ...household, orgMembership: membership };
    const oneLead = { ...twoLeads, householdMembers: [adult(1, "Lead Adult"), adult(2, "Other Adult")], householdLeads: [{ personId: 1 }] };

    const open = async (shown: object) => {
      const fetchMock = mockFetchJson({
        "/api/membership-ops/households?id=55": { household: shown },
        "/api/membership-ops/households/55": { household: shown },
      });
      renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);
      await screen.findByDisplayValue("Smith Family");
      return fetchMock;
    };

    it.each([
      ["Remove lead", twoLeads],
      ["Make lead", oneLead],
    ])("turns %s off, with the reason, for the viewer's own household", async (name, shown) => {
      setSession({ id: 9, isBoardMember: true, householdId: 55, householdLead: false });
      await open(shown);

      for (const button of screen.getAllByRole("button", { name })) {
        expect(button).toBeDisabled();
        expect(button).toHaveAccessibleDescription(LEADS_REASON);
      }
      expect(screen.getByText(LEADS_REASON)).toBeInTheDocument();
    });

    it.each([
      ["Remove lead", "a lead of the household", twoLeads, { householdId: 55, householdLead: true }],
      ["Make lead", "a lead of the household", oneLead, { householdId: 55, householdLead: true }],
      ["Remove lead", "someone from another household", twoLeads, { householdId: 56, householdLead: false }],
      ["Make lead", "someone from another household", oneLead, { householdId: 56, householdLead: false }],
    ])("offers %s to %s", async (name, _who, shown, viewer) => {
      setSession({ id: 9, isBoardMember: true, ...viewer });
      await open(shown);

      for (const button of screen.getAllByRole("button", { name })) expect(button).toBeEnabled();
      expect(screen.queryByText(LEADS_REASON)).not.toBeInTheDocument();
    });

    it.each([
      ["the viewer's own household", 55, "ACTIVE", OWN_SWITCH_REASON],
      ["a denied household", 56, "DENIED", DENIED_SWITCH_REASON],
    ])("turns the volunteer-only switch off for %s, and still saves the rest", async (_label, householdId, status, reason) => {
      setSession({ id: 9, isBoardMember: true, householdId, householdLead: true });
      const fetchMock = await open({ ...twoLeads, orgMembership: { ...membership, status } });

      const toggle = screen.getByRole("switch", { name: /^Volunteer-only household/ });
      expect(toggle).toBeDisabled();
      expect(toggle).toHaveAccessibleDescription(reason);
      expect(screen.getByText(reason)).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText("Household Name"), { target: { value: "Smith Fam" } });
      fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));
      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Household updated." })));
      const [, patchOpts] = fetchMock.mock.calls.find(([, opts]) => opts?.method === "PATCH")!;
      expect(JSON.parse(patchOpts!.body as string)).toEqual(expect.objectContaining({ name: "Smith Fam", isVolunteerFamily: true }));
    });

    it("offers the volunteer-only switch on another household", async () => {
      setSession({ id: 9, isBoardMember: true, householdId: 56 });
      await open(twoLeads);
      expect(screen.getByRole("switch", { name: /^Volunteer-only household/ })).toBeEnabled();
    });
  });

  it("omits the membership fields from the PATCH body for a membership-less household", async () => {
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households?id=55": { household },
      "/api/membership-ops/households/55": { household },
    });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} onSaved={jest.fn()} />);
    await screen.findByDisplayValue("Smith Family");

    fireEvent.change(screen.getByLabelText("Household Name"), { target: { value: "Smith Fam" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes — As Admin" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership-ops/households/55", expect.objectContaining({ method: "PATCH" })),
    );
    const [, patchOpts] = fetchMock.mock.calls.find(([, opts]) => opts?.method === "PATCH")!;
    const body = JSON.parse(patchOpts!.body as string);
    expect(body).toEqual(expect.objectContaining({ name: "Smith Fam" }));
    expect(body).not.toHaveProperty("isVolunteerFamily");
    expect(body).not.toHaveProperty("memberSince");
  });

  it("shows the no-leads state for a household with no household leads", async () => {
    const noLeads = { ...household, householdLeads: undefined, name: null };
    mockFetchJson({ "/api/membership-ops/households?id=55": { household: noLeads } });
    renderWithProviders(<AdminEditHouseholdModal householdId={55} opened={true} onClose={jest.fn()} />);

    expect(await screen.findByText("No leads on this household.")).toBeInTheDocument();
    expect(screen.getByText("Edit Household Info — Household #55")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove lead" })).not.toBeInTheDocument();
  });
});
