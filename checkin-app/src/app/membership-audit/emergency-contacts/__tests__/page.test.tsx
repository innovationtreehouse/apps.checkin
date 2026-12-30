type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import MissingEmergencyContactsPage from "../page";

beforeEach(() => resetRtl());

describe("membership-audit/emergency-contacts page", () => {
  it("renders the all-clear empty state", async () => {
    mockFetchJson({ "/api/membership-audit/households-missing-contact": { households: [] } });
    renderWithProviders(<MissingEmergencyContactsPage />);

    expect(await screen.findByText(/every household with someone in an unfinished program has a valid emergency contact/)).toBeInTheDocument();
  });

  it("says why each household has no valid contact", async () => {
    const contact = { id: 1, name: "Aunt May", isPhoneMissing: false, memberName: null };
    const household = (id: number, contacts: object[]) => ({
      id,
      name: `Family ${id}`,
      leads: [{ id, name: `Lead ${id}`, phone: "5551234567", email: `lead${id}@example.com` }],
      contacts,
    });
    mockFetchJson({
      "/api/membership-audit/households-missing-contact": {
        households: [
          household(1, []),
          household(2, [{ ...contact, isPhoneMissing: true }, { ...contact, id: 2, name: "" }]),
          household(3, [{ ...contact, name: "", isPhoneMissing: true }]),
          household(4, [{ ...contact, name: "Bob Lee", memberName: "bob lee" }, { ...contact, id: 2, name: "Bobby", memberName: "Robert Lee" }]),
          household(5, [{ ...contact, name: "", memberName: "Cy Lee" }]),
        ],
      },
    });
    renderWithProviders(<MissingEmergencyContactsPage />);

    expect(await screen.findByText("No emergency contact on file.")).toBeInTheDocument();
    for (const reason of [
      "Aunt May has no phone number.",
      "A contact has no name.",
      "A contact has no name or phone number.",
      "bob lee is now a member of the household.",
      "Bobby is now a member of the household (Robert Lee).",
      "Cy Lee is now a member of the household.",
    ]) {
      expect(screen.getByText(reason)).toBeInTheDocument();
    }
  });

  it("shows the failure, not the all-clear, when the load fails", async () => {
    mockFetchJson({});
    renderWithProviders(<MissingEmergencyContactsPage />);

    expect(await screen.findByText("Couldn't load households missing a contact")).toBeInTheDocument();
    expect(screen.queryByText(/Every active household/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("lists a household with no members, and says it has no lead", async () => {
    mockFetchJson({
      "/api/membership-audit/households-missing-contact": { households: [{ id: 7, name: "Empty Family", leads: [], contacts: [] }] },
    });
    renderWithProviders(<MissingEmergencyContactsPage />);

    expect(await screen.findByText("Empty Family")).toBeInTheDocument();
    expect(screen.getByText("No designated leads found.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit household" })).toBeInTheDocument();
  });

  it("shows how to reach each lead, falling back when a detail is missing", async () => {
    mockFetchJson({
      "/api/membership-audit/households-missing-contact": {
        households: [{
          id: 8,
          name: null,
          contacts: [],
          leads: [
            { id: 1, name: "Pat Lead", phone: "5551234567", email: "pat@example.com" },
            { id: 2, name: null, phone: null, email: "sam@example.com" },
            { id: 3, name: null, phone: null, email: null },
          ],
        }],
      },
    });
    renderWithProviders(<MissingEmergencyContactsPage />);

    expect(await screen.findByText("Household #8")).toBeInTheDocument();
    const leadCard = (label: string) => screen.getByText(label).parentElement!;
    expect(leadCard("Pat Lead")).toHaveTextContent(/^Pat LeadPhone: 555-123-4567Email: pat@example\.com$/);
    expect(leadCard("sam@example.com")).toHaveTextContent(/^sam@example\.comPhone: Not providedEmail: sam@example\.com$/);
    expect(leadCard("Person #3")).toHaveTextContent(/^Person #3Phone: Not provided$/);
    expect(screen.queryByText("No designated leads found.")).not.toBeInTheDocument();
  });

  describe("editing a household from its card", () => {
    const lead = { name: "Pat Lead", phone: "5551234567", email: "pat@example.com" };
    const listed = (id: number, name: string) => ({ id, name, leads: [{ ...lead, id }], contacts: [] });
    let saved: boolean;
    let fetchMock: ReturnType<typeof mockFetchJson>;

    /** Lists two households and opens the second one's editor. Its save takes it off the list. */
    async function openSecondHousehold() {
      saved = false;
      fetchMock = mockFetchJson({
        "/api/membership-audit/households-missing-contact": () => ({
          households: [listed(7, "First Family"), ...(saved ? [] : [listed(9, "Second Family")])],
        }),
        "/api/membership-ops/households?id=9": { household: { id: 9, name: "Second Family" } },
        "/api/membership-ops/households/9": () => {
          saved = true;
          return { household: { id: 9, name: "Second Family" } };
        },
      });
      renderWithProviders(<MissingEmergencyContactsPage />);
      await screen.findByText("Second Family");
      fireEvent.click(screen.getAllByRole("button", { name: "Edit household" })[1]);
      const dialog = await screen.findByRole("dialog");
      expect(await within(dialog).findByDisplayValue("Second Family")).toBeInTheDocument();
      return within(dialog);
    }
    const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");

    it("saves the contact to that household, closes, and drops it from the list", async () => {
      const dialog = await openSecondHousehold();
      fireEvent.change(dialog.getByLabelText("Emergency Contact Name"), { target: { value: "Aunt May" } });
      fireEvent.change(dialog.getByLabelText("Emergency Contact Phone"), { target: { value: "5551234567" } });
      fireEvent.click(dialog.getByRole("button", { name: "Save Changes — As Admin" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(screen.queryByText("Second Family")).not.toBeInTheDocument());
      expect(screen.getByText("First Family")).toBeInTheDocument();
      expect(patches()).toHaveLength(1);
      const [url, init] = patches()[0];
      expect(url).toBe("/api/membership-ops/households/9");
      expect(JSON.parse(init!.body as string)).toMatchObject({ emergencyContactName: "Aunt May", emergencyContactPhone: "5551234567" });
    });

    it("closes on Cancel without saving, and keeps the household listed", async () => {
      const dialog = await openSecondHousehold();
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(screen.getByText("Second Family")).toBeInTheDocument();
      expect(patches()).toHaveLength(0);
    });
  });
});
