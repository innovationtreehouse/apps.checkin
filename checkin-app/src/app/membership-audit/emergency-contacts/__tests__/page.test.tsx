import { screen } from "@testing-library/react";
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
    const household = (id: number, contacts: object[]) => ({ id, name: `Family ${id}`, leads: [], contacts });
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

  it("lists a household with no lead, and says it has none", async () => {
    mockFetchJson({
      "/api/membership-audit/households-missing-contact": { households: [{ id: 7, name: "Leadless Family", leads: [], contacts: [] }] },
    });
    renderWithProviders(<MissingEmergencyContactsPage />);

    expect(await screen.findByText("Leadless Family")).toBeInTheDocument();
    expect(screen.getByText("No designated leads found.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit household" })).toBeInTheDocument();
  });
});
