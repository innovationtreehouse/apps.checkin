// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { act, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, setSession, resetRtl, router } from "@/test-helpers/rtl";
import { pinTimezone } from "@/test-helpers/tz";
import { settleAfter } from "@/test-helpers/settle";
import { ORG_DOMAIN } from "@/lib/config";
import HouseholdPage from "../page";

// Successes and failures both show through notifications.show (no inline banner); assert on the mock.
const NETWORK_ERROR = "Couldn't reach the server. Check your connection and try again.";
const expectToast = (message: string) =>
  expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message }));

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
});

// `mockFetchJson`/`mockRoutes` always answer a matched url with 200, and one value
// per url regardless of method. Several branches below need a specific method
// and/or a non-2xx status on a url other tests hit successfully (e.g. GET
// /api/household succeeding while PATCH /api/household fails) — routedFetch
// matches by url substring + method, and `result` may be a function for a
// stateful sequence of responses across repeated calls to the same route.
type RouteResult = { ok?: boolean; status?: number; body?: unknown; throws?: boolean };
function routedFetch(rules: { url: string; method?: string; result: RouteResult | (() => RouteResult) }[]) {
  const fn = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method || "GET").toUpperCase();
    const rule = rules.find((r) => url.includes(r.url) && (!r.method || r.method === method));
    const res = rule ? (typeof rule.result === "function" ? rule.result() : rule.result) : { ok: false, status: 404, body: {} };
    if (res.throws) throw new Error("network error");
    const body = res.body ?? {};
    return {
      ok: res.ok !== false,
      status: res.status ?? (res.ok !== false ? 200 : 500),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response;
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

const householdData = {
  id: 55,
  name: "Smith Household",
  householdMembers: [
    { id: 10, name: "Sam Smith", email: "sam@example.com", phone: "5125551234", dateOfBirth: "1980-01-01", isHouseholdLead: true },
    { id: 11, name: "Jamie Smith", email: "", dateOfBirth: "2012-05-01", isHouseholdLead: false },
  ],
  orgMembership: { status: "ACTIVE", memberSince: "2024-01-01T00:00:00.000Z", isVolunteerFamily: false },
  line1: "123 Main St", line2: "", city: "Austin", state: "TX", postalCode: "78701",
};

function mockRoutes(overrides: Record<string, unknown | (() => unknown)> = {}) {
  return mockFetchJson({
    "/api/household/emergency-contacts": { contacts: [] },
    "/api/household/settings": {},
    "/api/household/member": {},
    "/api/household/lead": {},
    "/api/household/mail-aliases": [],
    "/api/household": { household: householdData },
    ...overrides,
  });
}

describe("HouseholdPage add member submit", () => {
  const readRules = [
    { url: "/api/household/emergency-contacts", result: { body: { contacts: [] } } },
    { url: "/api/household/mail-aliases", method: "GET", result: { body: [] } },
    { url: "/api/household", method: "GET", result: { body: { household: householdData } } },
  ];

  async function openAddForm() {
    setSession({ id: 10, email: "sam@example.com" });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });
    fireEvent.click(screen.getByRole("button", { name: "+ Add Household Member" }));
    fireEvent.change(screen.getByLabelText("Full Name"), { target: { value: "Robin Smith" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));
    return screen.getByRole("button", { name: "Save / Invite" });
  }

  it("sends one add while the first is in flight, from a second click or Enter", async () => {
    let release: (res: Response) => void = () => {};
    const writes = jest.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const reads = routedFetch(readRules);
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PATCH" ? writes() : reads(input, init)) as unknown as typeof fetch;

    const save = await openAddForm();
    fireEvent.click(save);
    fireEvent.click(save);
    fireEvent.submit(save.closest("form") as HTMLFormElement);

    expect(writes).toHaveBeenCalledTimes(1);
    expect(save).toBeDisabled();

    await act(async () => { release({ ok: true, status: 200, json: async () => ({}), text: async () => "{}" } as Response); });
    await waitFor(() => expect(screen.queryByLabelText("Full Name")).not.toBeInTheDocument());
  });

  it.each([
    ["the server refuses", { ok: false, status: 500, body: { error: "Refused" } }],
    ["the network fails", { throws: true }],
  ])("lets the lead submit again when %s", async (_name, result) => {
    const fetchMock = routedFetch([...readRules, { url: "/api/household", method: "PATCH", result }]);
    const writeCount = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").length;

    const save = await openAddForm();
    fireEvent.click(save);
    await waitFor(() => expect(writeCount()).toBe(1));
    await waitFor(() => expect(save).toBeEnabled());

    fireEvent.click(save);
    await waitFor(() => expect(writeCount()).toBe(2));
  });

  describe("asking the only lead to make a new adult a second lead", () => {
    const added = { member: { id: 12, name: "Robin Smith", isDeclaredAdult: true, isHouseholdLead: false } };

    it("asks, and Yes makes them a lead through the lead route", async () => {
      const fetchMock = routedFetch([
        ...readRules,
        { url: "/api/household", method: "PATCH", result: { body: added } },
        { url: "/api/household/lead", method: "POST", result: { body: {} } },
      ]);
      fireEvent.click(await openAddForm());

      fireEvent.click(await screen.findByRole("button", { name: "Yes, make them a second lead" }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/household/lead", expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ personId: 12 }),
      })));
    });

    it("No leaves them an adult who isn't a lead, recording nothing", async () => {
      const fetchMock = routedFetch([...readRules, { url: "/api/household", method: "PATCH", result: { body: added } }]);
      fireEvent.click(await openAddForm());

      fireEvent.click(await screen.findByRole("button", { name: "No" }));

      await waitFor(() => expect(screen.queryByRole("button", { name: "Yes, make them a second lead" })).not.toBeInTheDocument());
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/household/lead"))).toBe(false);
    });

    it("doesn't ask about a child", async () => {
      routedFetch([...readRules, { url: "/api/household", method: "PATCH", result: { body: { member: { id: 12, name: "Kit", dateOfBirth: "2018-01-01", isHouseholdLead: false } } } }]);
      fireEvent.click(await openAddForm());

      await waitFor(() => expect(screen.queryByLabelText("Full Name")).not.toBeInTheDocument());
      expect(screen.queryByRole("button", { name: "Yes, make them a second lead" })).not.toBeInTheDocument();
    });
  });
});

describe("HouseholdPage", () => {
  pinTimezone();

  // memberSince is a calendar date at UTC midnight; a Jan 1 start read with a
  // local getFullYear() west of UTC reports the previous year.
  it("reads the memberSince year in UTC, not the viewer's local zone", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes();
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByText("✓ Treehouse Member since 2024")).toBeInTheDocument();
  });

  it("loads and renders household members", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes();
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByRole("heading", { name: "Smith Household", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/Member since/)).toBeInTheDocument();
    expect(screen.getByText("Sam Smith")).toBeInTheDocument();
    expect(screen.getByText("Jamie Smith")).toBeInTheDocument();
    expect(screen.getByText("Household Lead")).toBeInTheDocument();
    expect(screen.getByText("No emergency contact on file. Add at least one.")).toBeInTheDocument();
  });

  it("labels each background-check status the route sends, and shows none without one", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    const member = (id: number, name: string, status?: string) => ({ id, name, isDeclaredAdult: true, bgStatus: { personId: id, ...(status && { status }) } });
    mockRoutes({
      "/api/household": {
        household: {
          ...householdData,
          householdMembers: [
            { ...member(10, "Sam Smith", "VALID"), isHouseholdLead: true },
            member(12, "Alex Smith", "EXPIRES_BEFORE_NEXT_YEAR"),
            member(13, "Robin Smith", "EXPIRED"),
            member(14, "Kim Smith"),
            { id: 11, name: "Jamie Smith", dateOfBirth: "2012-05-01" },
          ],
        },
      },
    });
    renderWithProviders(<HouseholdPage />);

    const card = async (name: string) => (await screen.findByText(name)).closest(".mantine-Card-root") as HTMLElement;
    expect(within(await card("Sam Smith")).getByText("Background check: Valid")).toBeInTheDocument();
    expect(within(await card("Alex Smith")).getByText("Background check: Expires before upcoming year")).toBeInTheDocument();
    expect(within(await card("Robin Smith")).getByText("Background check: Expired")).toBeInTheDocument();
    expect(within(await card("Kim Smith")).queryByText(/Background check/)).toBeNull();
    expect(within(await card("Jamie Smith")).queryByText(/Background check/)).toBeNull();
  });

  it("does not load emergency contacts for a member who is not the household lead", async () => {
    setSession({ id: 11, email: "" });
    const fetchMock = mockRoutes();
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByText("Jamie Smith")).toBeInTheDocument();
    expect(screen.queryByText("Emergency Contacts")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/household/emergency-contacts");
  });

  it.each([
    ["no phone", undefined, true],
    ["a phone", "5125551234", false],
  ])("shows the lead viewer the phone badge on a lead card only when it has no phone (%s)", async (_label, phone, badge) => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({
      "/api/household": {
        household: {
          ...householdData,
          householdMembers: [{ ...householdData.householdMembers[0], phone }, householdData.householdMembers[1]],
        },
      },
    });
    renderWithProviders(<HouseholdPage />);

    const card = (await screen.findByText("Sam Smith")).closest(".mantine-Card-root") as HTMLElement;
    expect(within(card).queryByText("Add a phone number") !== null).toBe(badge);
  });

  it("shows a member who is not a lead the address, and no other member's email, phone, allergies or age", async () => {
    setSession({ id: 11, email: "" });
    mockRoutes({
      "/api/household": {
        household: {
          ...householdData,
          householdMembers: [
            { id: 10, name: "Sam Smith", isHouseholdLead: true },
            { id: 11, name: "Jamie Smith", email: "jamie@example.com", dateOfBirth: "2012-05-01", allergies: "peanuts", isHouseholdLead: false },
          ],
        },
      },
    });
    renderWithProviders(<HouseholdPage />);

    const card = (await screen.findByText("Sam Smith")).closest(".mantine-Card-root") as HTMLElement;
    expect(within(card).queryByText("Age Unavailable")).toBeNull();
    expect(within(card).queryByText("Add a phone number")).toBeNull();
    const own = screen.getByText("Jamie Smith").closest(".mantine-Card-root") as HTMLElement;
    expect(within(own).getByText("jamie@example.com")).toBeInTheDocument();
    expect(within(own).getByText("Allergies: peanuts")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Household Address" })).toBeInTheDocument();
    expect(screen.getByText("123 Main St, Austin, TX 78701")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save household details" })).toBeNull();
  });

  it("shows a member who is not a lead only their own background-check status", async () => {
    setSession({ id: 11, email: "" });
    mockRoutes({
      "/api/household": {
        household: {
          ...householdData,
          householdMembers: [
            { id: 10, name: "Sam Smith", isHouseholdLead: true, bgStatus: { personId: 10, status: "EXPIRED" } },
            { id: 11, name: "Jamie Smith", isDeclaredAdult: true, isHouseholdLead: false, bgStatus: { personId: 11, status: "VALID" } },
          ],
        },
      },
    });
    renderWithProviders(<HouseholdPage />);

    const lead = (await screen.findByText("Sam Smith")).closest(".mantine-Card-root") as HTMLElement;
    expect(within(lead).queryByText(/Background check/)).toBeNull();
    const own = screen.getByText("Jamie Smith").closest(".mantine-Card-root") as HTMLElement;
    expect(within(own).getByText("Background check: Valid")).toBeInTheDocument();
  });

  it("shows the lead every member's email and allergies", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({
      "/api/household": {
        household: {
          ...householdData,
          householdMembers: [
            householdData.householdMembers[0],
            { id: 11, name: "Jamie Smith", email: "jamie@example.com", dateOfBirth: "2012-05-01", allergies: "peanuts", isHouseholdLead: false },
          ],
        },
      },
    });
    renderWithProviders(<HouseholdPage />);

    const card = (await screen.findByText("Jamie Smith")).closest(".mantine-Card-root") as HTMLElement;
    expect(within(card).getByText("jamie@example.com")).toBeInTheDocument();
    expect(within(card).getByText("Allergies: peanuts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save household details" })).toBeInTheDocument();
  });

  it("adds a household member", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    const fetchMock = mockRoutes();
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "+ Add Household Member" }));
    expect(screen.getByText(/Printed on name badges exactly as typed/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Full Name"), { target: { value: "Robin Smith" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));
    // Phone must be capturable on ADD, not only on a later edit.
    fireEvent.change(screen.getByLabelText("Phone (optional)"), { target: { value: "5125551234" } });
    // Allergies (safety data) must be capturable on ADD, not only on a later edit.
    fireEvent.change(screen.getByLabelText("Allergies (optional)"), { target: { value: "Bees" } });
    fireEvent.click(screen.getByRole("button", { name: "Save / Invite" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/household",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ memberName: "Robin Smith", memberEmail: "", memberDob: "", memberPhone: "5125551234", memberOver25: true, memberAllergies: "Bees" }),
        }),
      ),
    );
  });

  it("saves the household address", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    const fetchMock = mockRoutes();
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Save household details" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/household/settings",
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
    expectToast("Settings updated successfully!");
  });

  it("adds an emergency contact", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    const fetchMock = mockRoutes();
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "+ Add Contact" }));
    fireEvent.change(screen.getByLabelText("Contact Name"), { target: { value: "Pat Neighbor" } });
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "5125559999" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Contact" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/household/emergency-contacts",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("prompts a lead to join when the household isn't a member yet", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({ "/api/household": { household: { ...householdData, orgMembership: null } } });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(screen.getByText("Your household isn't a Treehouse Member yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Join the Treehouse!" }));
    expect(router.push).toHaveBeenCalledWith("/membership");
  });

  it("shows a staff account no join prompt", async () => {
    setSession({ id: 10, email: `front-desk@${ORG_DOMAIN}` });
    mockRoutes({ "/api/household": { household: { ...householdData, orgMembership: null } } });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(screen.queryByText(/isn't a Treehouse Member/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Join the Treehouse!" })).not.toBeInTheDocument();
  });

  it("prompts a former member with no renewal open to join (REVOKED)", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({ "/api/household": { household: { ...householdData, orgMembership: { status: "REVOKED" } } } });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(screen.getByText("Your household isn't a Treehouse Member.")).toBeInTheDocument();
    expect(screen.queryByText("Renew your membership now!")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Join the Treehouse!" }));
    expect(router.push).toHaveBeenCalledWith("/membership");
  });

  it("prompts a former member with a renewal open to renew (REVOKED)", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({
      "/api/household": { household: { ...householdData, orgMembership: { status: "REVOKED" } } },
      "/api/membership/renewal-status": { renewalDue: true },
    });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(await screen.findByText("Renew your membership now!")).toBeInTheDocument();
    expect(screen.queryByText("Your household isn't a Treehouse Member.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Renew!" }));
    expect(router.push).toHaveBeenCalledWith("/membership");
  });

  it("prompts an ACTIVE member to renew when a renewal is open", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({ "/api/membership/renewal-status": { renewalDue: true } });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(await screen.findByText("Renew your membership now!")).toBeInTheDocument();
    expect(screen.queryByText(/Member since/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Renew!" }));
    expect(router.push).toHaveBeenCalledWith("/membership");
  });

  it("shows a lapsed ACTIVE household its valid-through date beside the renew nudge", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({ "/api/household": { household: householdData, validUntil: "2020-07-31" } });
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByText("Valid through Jul 31, 2020 (lapsed)")).toBeInTheDocument();
    expect(screen.getByText("Renew your membership now!")).toBeInTheDocument();
    expect(screen.queryByText(/Member since/)).not.toBeInTheDocument();
  });

  it("shows a covered ACTIVE member its valid-through date on the member badge", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({ "/api/household": { household: householdData, validUntil: "2099-07-31" } });
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByText("Valid through Jul 31, 2099")).toBeInTheDocument();
    expect(screen.getByText(/Member since/)).toBeInTheDocument();
    expect(screen.queryByText("Renew your membership now!")).not.toBeInTheDocument();
  });

  describe("won't be renewing", () => {
    const noted = { ...householdData, orgMembership: { ...householdData.orgMembership, notRenewingYear: 2026 } };
    const writes = (fetchSpy: jest.Mock) => fetchSpy.mock.calls.filter(([u, init]) => String(u).includes("/api/membership/not-renewing") && init?.method);

    it("a lead confirms, with the real end date, before the Board is told", async () => {
      setSession({ id: 10, email: "sam@example.com" });
      let current: unknown = householdData;
      const fetchSpy = mockRoutes({
        "/api/household": () => ({ household: current, validUntil: "2026-08-31" }),
        "/api/membership/not-renewing": () => { current = noted; return {}; },
      });
      renderWithProviders(<HouseholdPage />);

      fireEvent.click(await screen.findByRole("button", { name: "We won't be renewing" }));
      expect(screen.getByText(/continues through Aug 31, 2026, and\s+renewal emails stop/)).toBeInTheDocument();
      expect(writes(fetchSpy)).toHaveLength(0);

      fireEvent.click(screen.getByRole("button", { name: "Yes, tell the Board" }));
      expect(await screen.findByText(/You've told the Board you won't be renewing/)).toBeInTheDocument();
      expect(writes(fetchSpy).map(([, init]) => init.method)).toEqual(["POST"]);
    });

    it("cancelling sends nothing", async () => {
      setSession({ id: 10, email: "sam@example.com" });
      const fetchSpy = mockRoutes();
      renderWithProviders(<HouseholdPage />);

      fireEvent.click(await screen.findByRole("button", { name: "We won't be renewing" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(await screen.findByRole("button", { name: "We won't be renewing" })).toBeInTheDocument();
      expect(writes(fetchSpy)).toHaveLength(0);
    });

    it("a standing note shows with an undo, and the renew control stays", async () => {
      setSession({ id: 10, email: "sam@example.com" });
      const fetchSpy = mockRoutes({
        "/api/household": { household: noted },
        "/api/membership/renewal-status": { renewalDue: true, notRenewing: true },
        "/api/membership/not-renewing": {},
      });
      renderWithProviders(<HouseholdPage />);

      expect(await screen.findByText(/You've told the Board you won't be renewing/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Renew!" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "We won't be renewing" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(() => expect(writes(fetchSpy).map(([, init]) => init.method)).toEqual(["DELETE"]));
    });

    it("is not offered to a member who is not a lead", async () => {
      setSession({ id: 11, email: "" });
      mockRoutes({ "/api/household": { household: noted } });
      renderWithProviders(<HouseholdPage />);
      await screen.findByRole("heading", { name: "Smith Household", level: 1 });

      expect(screen.queryByRole("button", { name: "We won't be renewing" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    });
  });

  it("shows a volunteer-only badge when memberSince is absent", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({ "/api/household": { household: { ...householdData, orgMembership: { status: "ACTIVE", isVolunteerFamily: true } } } });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(screen.getByText("✓ Treehouse Member")).toBeInTheDocument();
    expect(screen.getByText("Volunteer-only family")).toBeInTheDocument();
  });

  it("validates required fields, then adds a member and surfaces a contact-collision warning", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    const fetchMock = routedFetch([
      { url: "/api/household/emergency-contacts", method: "GET", result: { ok: true, body: { contacts: [] } } },
      { url: "/api/household", method: "GET", result: { ok: true, body: { household: householdData } } },
      { url: "/api/household", method: "PATCH", result: { ok: true, body: { warning: { message: "Robin matches an existing emergency contact." } } } },
    ]);
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "+ Add Household Member" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Full Name")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "+ Add Household Member" }));
    fireEvent.click(screen.getByRole("button", { name: "Save / Invite" }));
    expect(await screen.findByText("Name is required.")).toBeInTheDocument();
    expect(screen.getByText("Date of birth is required for anyone under 25.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Full Name"), { target: { value: "Robin Smith" } });
    fireEvent.change(screen.getByLabelText("Email (Optional)"), { target: { value: "not-an-email" } });
    fireEvent.click(screen.getByRole("button", { name: "Save / Invite" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();
    expect(screen.getByText("Date of birth is required for anyone under 25.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Email (Optional)"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "2000-01-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Save / Invite" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/household", expect.objectContaining({ method: "PATCH" })),
    );
    expect(await screen.findByText("⚠️ Robin matches an existing emergency contact.")).toBeInTheDocument();
    // applyContactWarning drops the lead straight into the add-contact form.
    expect(screen.getByRole("button", { name: "Add Contact" })).toBeInTheDocument();
  });

  it("shows a server error and a network error when adding a member fails", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    let attempt = 0;
    routedFetch([
      { url: "/api/household/emergency-contacts", method: "GET", result: { ok: true, body: { contacts: [] } } },
      { url: "/api/household", method: "GET", result: { ok: true, body: { household: householdData } } },
      {
        url: "/api/household", method: "PATCH",
        result: () => (attempt++ === 0 ? { ok: false, status: 400, body: { error: "Household is full." } } : { throws: true }),
      },
    ]);
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "+ Add Household Member" }));
    fireEvent.change(screen.getByLabelText("Full Name"), { target: { value: "Robin Smith" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));
    fireEvent.click(screen.getByRole("button", { name: "Save / Invite" }));
    await waitFor(() => expectToast("Household is full."));

    fireEvent.click(screen.getByRole("button", { name: "Save / Invite" }));
    await waitFor(() => expectToast(NETWORK_ERROR));
  });

  it("edits a household member: cancels, validates, toggles the lead checkbox, and shows a lead-rejection warning", async () => {
    const editHousehold = {
      ...householdData,
      householdMembers: [
        { id: 10, name: "Sam Smith", email: "sam@example.com", phone: "5125551234", dateOfBirth: "1980-01-01", isHouseholdLead: true },
        { id: 12, name: "Casey Smith", email: "", isDeclaredAdult: true, isHouseholdLead: false },
      ],
    };
    setSession({ id: 10, email: "sam@example.com" });
    let attempt = 0;
    const fetchMock = routedFetch([
      { url: "/api/household/emergency-contacts", method: "GET", result: { ok: true, body: { contacts: [] } } },
      { url: "/api/household", method: "GET", result: { ok: true, body: { household: editHousehold } } },
      {
        url: "/api/household/member", method: "PATCH",
        result: () => (attempt++ === 0
          ? { ok: true, body: { leadRejection: "the household already has the maximum number of leads." } }
          : { ok: true, body: {} }),
      },
    ]);
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    // Casey (non-lead, no dob, declared adult) -> Household Lead checkbox visible immediately.
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[1]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Household Lead")).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[1]);
    const nameInput = screen.getByLabelText("Name");
    fireEvent.change(nameInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Name is required.")).toBeInTheDocument();

    fireEvent.change(nameInput, { target: { value: "Casey Smith" } });
    fireEvent.click(screen.getByLabelText("Household Lead"));
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter a valid 10-digit US phone number.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "5125559999" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/household/member",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ personId: 12, name: "Casey Smith", nickname: "", email: "", dob: "", phone: "5125559999", isLead: true, over25: true, allergies: "" }),
        }),
      ),
    );
    expect(await screen.findByText(/Household member updated, but not added as a lead/)).toBeInTheDocument();

    // Self-edit: the Household Lead checkbox never applies to the viewer's own card.
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    expect(screen.queryByLabelText("Household Lead")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expectToast("Household member updated successfully!"));
  });

  // A member whose email the server would refuse to change (a sign-in, a board
  // grant, a Volunteer Family) gets a locked field with whom to contact, and the
  // edit leaves email out of the PATCH body.
  describe("locked member email", () => {
    const lockedHousehold = {
      ...householdData,
      householdMembers: [
        { id: 10, name: "Sam Smith", email: "sam@example.com", phone: "5125551234", dateOfBirth: "1980-01-01", isHouseholdLead: true, emailLocked: true },
        { id: 12, name: "Casey Smith", email: "", isDeclaredAdult: true, isHouseholdLead: false, emailLocked: false },
      ],
    };

    it.each([
      ["Board <board@example.org>", "To change this email, contact the Board at board@example.org."],
      [null, "To change this email, contact the Board."],
    ])("locks the email with whom to contact (board address %p) and omits it on save", async (boardReplyTo, help) => {
      setSession({ id: 10, email: "sam@example.com" });
      const fetchMock = mockRoutes({ "/api/household": { household: lockedHousehold, boardReplyTo } });
      renderWithProviders(<HouseholdPage />);
      await screen.findByRole("heading", { name: "Smith Household", level: 1 });

      fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
      expect(screen.getByLabelText("Email")).toBeDisabled();
      expect(screen.getByText(help)).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expectToast("Household member updated successfully!"));
      const [, patchOpts] = fetchMock.mock.calls.find(([url, init]) => String(url) === "/api/household/member" && init?.method === "PATCH")!;
      expect(JSON.parse(patchOpts!.body as string)).not.toHaveProperty("email");
    });

    it("leaves the email editable for an unlocked member", async () => {
      setSession({ id: 10, email: "sam@example.com" });
      mockRoutes({ "/api/household": { household: lockedHousehold, boardReplyTo: null } });
      renderWithProviders(<HouseholdPage />);
      await screen.findByRole("heading", { name: "Smith Household", level: 1 });

      fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[1]);
      expect(screen.getByLabelText("Email")).not.toBeDisabled();
      expect(screen.queryByText(/To change this email/)).not.toBeInTheDocument();
    });
  });

  it("offers a youth no Edit on their own card, and a lead Edit on a youth's", async () => {
    setSession({ id: 11, email: "jamie@example.com" });
    mockRoutes();
    const { unmount } = renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    unmount();

    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes();
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });
    expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(2);
  });

  it("promotes a household member to lead, and shows a server error on failure", async () => {
    const leadHousehold = {
      ...householdData,
      householdMembers: [
        { id: 10, name: "Sam Smith", email: "sam@example.com", phone: "5125551234", dateOfBirth: "1980-01-01", isHouseholdLead: true },
        { id: 12, name: "Casey Smith", email: "", isDeclaredAdult: true, isHouseholdLead: false },
      ],
    };
    setSession({ id: 10, email: "sam@example.com" });
    let attempt = 0;
    const fetchMock = routedFetch([
      { url: "/api/household/emergency-contacts", method: "GET", result: { ok: true, body: { contacts: [] } } },
      { url: "/api/household", method: "GET", result: { ok: true, body: { household: leadHousehold } } },
      {
        url: "/api/household/lead", method: "POST",
        result: () => (attempt++ === 0 ? { ok: true, body: {} } : { ok: false, status: 400, body: { error: "Already a lead." } }),
      },
    ]);
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Make Lead" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/household/lead",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ personId: 12 }) }),
      ),
    );
    await waitFor(() => expectToast("Household member promoted to lead successfully!"));

    fireEvent.click(screen.getByRole("button", { name: "Make Lead" }));
    await waitFor(() => expectToast("Already a lead."));
  });

  it("offers Make Lead only to a known adult, not to a member with no age on file", async () => {
    const mixedHousehold = {
      ...householdData,
      householdMembers: [
        { id: 10, name: "Sam Smith", email: "sam@example.com", phone: "5125551234", dateOfBirth: "1980-01-01", isHouseholdLead: true },
        { id: 12, name: "Casey Smith", email: "", isDeclaredAdult: true, isHouseholdLead: false },
        { id: 13, name: "Alex Smith", email: "", isHouseholdLead: false },
        { id: 14, name: "Jamie Smith", email: "", dateOfBirth: "2012-05-01", isHouseholdLead: false },
      ],
    };
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({ "/api/household": { household: mixedHousehold } });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(screen.getAllByRole("button", { name: "Make Lead" })).toHaveLength(1);
    const casey = screen.getByText("Casey Smith").closest(".mantine-Card-root") as HTMLElement;
    expect(within(casey).getByRole("button", { name: "Make Lead" })).toBeInTheDocument();
  });

  it("hides add-member controls for staff accounts and renders varied age badges", async () => {
    const variedHousehold = {
      ...householdData,
      householdMembers: [
        { id: 10, name: "Sam Smith", email: "sam@example.com", phone: "5125551234", dateOfBirth: "1980-01-01", isHouseholdLead: true }, // lead, adult via dob
        { id: 11, name: "Jamie Smith", email: "", dateOfBirth: "2012-05-01" }, // kid via dob
        { id: 13, name: "Alex Smith", email: "" }, // no dob, not declared -> Age Unavailable
        { id: 14, name: "Zoe Smith", email: "" }, // no dob, not declared -> both-no-dob sort branch
      ],
    };
    setSession({ id: 10, email: "sam@innovationtreehouse.org", hd: "innovationtreehouse.org" });
    mockRoutes({ "/api/household": { household: variedHousehold } });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    expect(screen.getAllByText("Age Unavailable")).toHaveLength(2);
    expect(screen.getByText("Adult")).toBeInTheDocument();
    expect(screen.getByText(/^Age \(/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ Add Household Member" })).not.toBeInTheDocument();
  });

  it("blocks deleting the last valid emergency contact via a disabled Remove", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    const fetchMock = mockRoutes({
      "/api/household/emergency-contacts": { contacts: [{ id: 1, name: "Pat Neighbor", phone: "5125551234", email: null, relationship: "Aunt", priority: 1, invalid: false }] },
    });
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    // Last valid contact: Remove renders data-disabled and a click is a no-op.
    const removeBtn = screen.getByRole("button", { name: "Remove" });
    expect(removeBtn).toHaveAttribute("data-disabled");
    fireEvent.click(removeBtn);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("/emergency-contacts/1"), expect.objectContaining({ method: "DELETE" }));
  });

  it("deletes a non-last emergency contact and edits another", async () => {
    let contactsState = [
      { id: 1, name: "Pat Neighbor", phone: "5125551234", email: null, relationship: "Aunt", priority: 1, invalid: false },
      { id: 2, name: "Jess Friend", phone: "5125555678", email: "jess@example.com", relationship: null, priority: 2, invalid: false },
    ];
    setSession({ id: 10, email: "sam@example.com" });
    const fetchMock = routedFetch([
      { url: "/api/household/emergency-contacts/2", method: "DELETE", result: () => { contactsState = contactsState.filter((c) => c.id !== 2); return { ok: true, body: {} }; } },
      { url: "/api/household/emergency-contacts/1", method: "PATCH", result: { ok: true, body: {} } },
      { url: "/api/household/emergency-contacts", method: "GET", result: () => ({ ok: true, body: { contacts: contactsState } }) },
      { url: "/api/household", method: "GET", result: { ok: true, body: { household: householdData } } },
    ]);
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });
    await screen.findByText("Jess Friend");

    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[1]);
    const dialog = await screen.findByRole("dialog", { name: "Remove this emergency contact?" });
    expect(dialog).toHaveTextContent("This takes Jess Friend and their details off your household's emergency contacts.");
    expect(dialog).toHaveTextContent("You can add them again here");
    expect(fetchMock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: "DELETE" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/household/emergency-contacts/2", expect.objectContaining({ method: "DELETE" })),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Emergency contact removed." })));
    await waitFor(() => expect(screen.queryByText("Jess Friend")).not.toBeInTheDocument());

    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    fireEvent.click(editButtons[editButtons.length - 1]); // Pat's contact-edit button (the only contact left, renders after any household-member edits)
    expect(screen.getByRole("button", { name: "Save Contact" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Contact" }));
    expect(await screen.findByText("Enter a valid 10-digit US phone number.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "5125551234" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Contact" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/household/emergency-contacts/1", expect.objectContaining({ method: "PATCH" })),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Emergency contact updated." })));
  });

  it("says an invalid contact can't be added again", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    mockRoutes({
      "/api/household/emergency-contacts": { contacts: [
        { id: 1, name: "Pat Neighbor", phone: "5125551234", email: null, relationship: null, priority: 1, invalid: false },
        { id: 2, name: "Robin Smith", phone: "5125555678", email: null, relationship: null, priority: 2, invalid: true },
      ] },
    });
    renderWithProviders(<HouseholdPage />);
    await screen.findByText("Robin Smith");

    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[1]);
    const dialog = await screen.findByRole("dialog", { name: "Remove this emergency contact?" });
    expect(dialog).toHaveTextContent("This takes Robin Smith");
    expect(dialog).toHaveTextContent("They can't be added again while they're part of your household.");
  });

  it("shows a contact server error in the lower right and keeps the form, and validates/cancels the contact form", async () => {
    setSession({ id: 10, email: "sam@example.com" });
    routedFetch([
      { url: "/api/household/emergency-contacts", method: "GET", result: { ok: true, body: { contacts: [] } } },
      { url: "/api/household/emergency-contacts", method: "POST", result: { ok: false, status: 400, body: { error: "Duplicate contact." } } },
      { url: "/api/household", method: "GET", result: { ok: true, body: { household: householdData } } },
    ]);
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });

    fireEvent.click(screen.getByRole("button", { name: "+ Add Contact" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Contact Name")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "+ Add Contact" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Contact" }));
    expect(await screen.findByText("Name is required.")).toBeInTheDocument();
    expect(screen.getByText("Enter a valid 10-digit US phone number.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Contact Name"), { target: { value: "Lee Cousin" } });
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "5125550000" } });
    fireEvent.change(screen.getByLabelText("Email (optional)"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Contact" }));
    expect(await screen.findByText("Enter a valid email address.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Email (optional)"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Contact" }));
    await waitFor(() => expectToast("Duplicate contact."));
    expect(screen.getByLabelText("Contact Name")).toHaveValue("Lee Cousin");
  });

  // ── Remaining server-error and network-error branches, one write route per
  //    test ───────────────────────────────────────────────────────────────────
  // Casey is a promotable non-lead adult; two contacts on file so either row's
  // Remove is enabled (the last valid contact's is not).
  const failureHousehold = { ...householdData, householdMembers: [...householdData.householdMembers, { id: 12, name: "Casey Smith", email: "", isDeclaredAdult: true }] };
  const failureLoadRules = [
    { url: "/api/household/emergency-contacts", method: "GET", result: { ok: true, body: { contacts: [
      { id: 9, name: "Old Contact", phone: "5125550000", email: null, relationship: null, priority: 1, invalid: false },
      { id: 8, name: "Backup Contact", phone: "5125550001", email: null, relationship: null, priority: 2, invalid: false },
    ] } } },
    { url: "/api/household/mail-aliases", method: "GET", result: { ok: true, body: [] } },
    { url: "/api/household", method: "GET", result: { ok: true, body: { household: failureHousehold } } },
  ];

  /** Render the loaded page as its lead, with `rules` layered over the GET routes. */
  async function renderWithFailingRoutes(rules: Parameters<typeof routedFetch>[0]) {
    setSession({ id: 10, email: "sam@example.com" });
    const fetchMock = routedFetch([...rules, ...failureLoadRules]);
    renderWithProviders(<HouseholdPage />);
    await screen.findByRole("heading", { name: "Smith Household", level: 1 });
    return fetchMock;
  }

  it("surfaces client-validation, server, and network failures when saving the address", async () => {
    let attempt = 0;
    await renderWithFailingRoutes([
      { url: "/api/household/settings", method: "PATCH", result: () => (attempt++ === 0 ? { ok: false, status: 400, body: { error: "Address refused." } } : { throws: true }) },
    ]);

    fireEvent.change(screen.getByLabelText(/Street Address/), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save household details" }));
    expect(await screen.findByText("Street address is required.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Street Address/), { target: { value: "123 Main St" } });
    fireEvent.click(screen.getByRole("button", { name: "Save household details" }));
    await waitFor(() => expectToast("Address refused."));

    fireEvent.click(screen.getByRole("button", { name: "Save household details" }));
    await waitFor(() => expectToast(NETWORK_ERROR));
  });

  it("toasts a network failure when adding an emergency contact", async () => {
    await renderWithFailingRoutes([
      { url: "/api/household/emergency-contacts", method: "POST", result: { throws: true } },
    ]);

    fireEvent.click(screen.getByRole("button", { name: "+ Add Contact" }));
    fireEvent.change(screen.getByLabelText("Contact Name"), { target: { value: "New Contact" } });
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "5125559000" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Contact" }));

    await waitFor(() => expectToast(NETWORK_ERROR));
  });

  it("surfaces server and network failures when removing an emergency contact", async () => {
    let attempt = 0;
    await renderWithFailingRoutes([
      { url: "/api/household/emergency-contacts/9", method: "DELETE", result: () => (attempt++ === 0 ? { ok: false, status: 400, body: { error: "Contact not found." } } : { throws: true }) },
    ]);

    // The refused delete leaves the question open, so the second try is made from it.
    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);
    const confirm = within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" });
    fireEvent.click(confirm);
    await waitFor(() => expectToast("Contact not found."));
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expectToast(NETWORK_ERROR));
  });

  it("surfaces server and network failures when editing a household member", async () => {
    let attempt = 0;
    await renderWithFailingRoutes([
      { url: "/api/household/member", method: "PATCH", result: () => (attempt++ === 0 ? { ok: false, status: 400, body: { error: "Update rejected." } } : { throws: true }) },
    ]);

    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expectToast("Update rejected."));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expectToast(NETWORK_ERROR));
  });

  it("toasts a network failure when promoting a household member to lead", async () => {
    const fetchMock = await renderWithFailingRoutes([
      { url: "/api/household/lead", method: "POST", result: { throws: true } },
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Make Lead" }));

    await waitFor(() => expectToast(NETWORK_ERROR));
    expect(fetchMock).toHaveBeenCalledWith("/api/household/lead", expect.objectContaining({ method: "POST" }));
  });
});

describe("HouseholdPage failed load", () => {
  // The trusted-adult panel on this page has its own load and Retry, so each Retry is found inside its own failure.
  const retryIn = (title: string) =>
    within(screen.getByText(title).closest(".mantine-Alert-root") as HTMLElement).getByRole("button", { name: "Retry" });

  it("shows an error with a retry when the household fails to load", async () => {
    setSession({ id: 10 });
    mockFetchJson({ "/api/membership/renewal-status": { renewalDue: false } });
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByText("Couldn't load your household")).toBeInTheDocument();

    mockRoutes({ "/api/membership/renewal-status": { renewalDue: false } });
    fireEvent.click(retryIn("Couldn't load your household"));
    expect(await screen.findByText("Smith Household")).toBeInTheDocument();
  });

  it("shows an error with a retry, never the no-contact warning, when contacts fail to load", async () => {
    setSession({ id: 10 });
    routedFetch([
      { url: "/api/household/emergency-contacts", result: { ok: false, status: 404 } },
      { url: "/api/household", method: "GET", result: { body: { household: householdData } } },
      { url: "/api/membership/renewal-status", result: { body: { renewalDue: false } } },
    ]);
    renderWithProviders(<HouseholdPage />);

    await settleAfter("/api/household/emergency-contacts");
    expect(screen.queryByText(/No emergency contact on file/)).not.toBeInTheDocument();
    expect(await screen.findByText("Couldn't load emergency contacts")).toBeInTheDocument();

    mockRoutes({ "/api/membership/renewal-status": { renewalDue: false } });
    fireEvent.click(retryIn("Couldn't load emergency contacts"));
    expect(await screen.findByText(/No emergency contact on file/)).toBeInTheDocument();
  });

  it("shows no no-contact warning before contacts have loaded", async () => {
    setSession({ id: 10 });
    routedFetch([
      { url: "/api/household/emergency-contacts", result: { ok: false, status: 503 } },
      { url: "/api/household", method: "GET", result: { body: { household: householdData } } },
    ]);
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByText("Emergency Contacts")).toBeInTheDocument();
    expect(screen.queryByText(/No emergency contact on file/)).not.toBeInTheDocument();
  });

  it("keeps an edited address when another card's write reloads the household", async () => {
    setSession({ id: 10 });
    const withAdult = { ...householdData, householdMembers: [...householdData.householdMembers, { id: 12, name: "Alex Smith", dateOfBirth: "1982-01-01", isHouseholdLead: false }] };
    mockRoutes({ "/api/household": { household: withAdult } });
    renderWithProviders(<HouseholdPage />);

    const street = await screen.findByPlaceholderText("123 Main St");
    fireEvent.change(street, { target: { value: "9 New Rd" } });
    fireEvent.click(screen.getByRole("button", { name: "Make Lead" }));

    await waitFor(() => expectToast("Household member promoted to lead successfully!"));
    expect(screen.getByPlaceholderText("123 Main St")).toHaveValue("9 New Rd");
  });

  it("shows an error with a retry when the renewal status fails to load", async () => {
    setSession({ id: 10 });
    mockRoutes();
    renderWithProviders(<HouseholdPage />);

    expect(await screen.findByText("Couldn't load your renewal status")).toBeInTheDocument();

    mockRoutes({ "/api/membership/renewal-status": { renewalDue: true } });
    fireEvent.click(retryIn("Couldn't load your renewal status"));
    expect(await screen.findByText("Renew your membership now!")).toBeInTheDocument();
  });
});
