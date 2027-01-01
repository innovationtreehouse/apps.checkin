// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());

import { act, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications, notificationsStore } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, setSession, resetRtl, router } from "@/test-helpers/rtl";
import { pinTimezone } from "@/test-helpers/tz";
import { ORG_DOMAIN } from "@/lib/config";
import AdminHouseholdsPage from "../page";

beforeEach(() => resetRtl());
afterEach(() => act(() => notifications.clean()));

const households = {
  households: [
    {
      id: 1,
      name: "The Smiths",
      orgMembership: { status: "ACTIVE" },
      householdMembers: [{ id: 10, name: "Pat Smith", email: "pat@example.com", isBoardMember: false }],
    },
    {
      id: 2,
      name: "The Joneses",
      orgMembership: null,
      householdMembers: [{ id: 20, name: "Jo Jones", email: "jo@example.com", isBoardMember: false }],
    },
  ],
  grantYears: [{ year: 2026, label: "2026-2027" }],
};

describe("membership-ops/households page", () => {
  pinTimezone();

  it("says the list failed instead of showing no households", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({}); // every fetch 404s
    renderWithProviders(<AdminHouseholdsPage />);

    expect(await screen.findByText("Couldn't load the households")).toBeInTheDocument();
    expect(screen.queryByText("No households found.")).not.toBeInTheDocument();
  });

  it("renders a UTC-midnight memberSince as its own calendar day, not the day before", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/households": {
        ...households,
        households: [{
          ...households.households[0],
          orgMembership: { status: "ACTIVE", memberSince: "2024-08-15T00:00:00.000Z" },
        }],
      },
    });
    const { container } = renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");

    expect(screen.getByRole("columnheader", { name: "BG check lapse date" })).toBeInTheDocument();
    expect(container.textContent).toContain("Aug 15, 2024");
    expect(container.textContent).not.toContain("Aug 14, 2024");
  });

  it("shows the members CSV download to the Board only", async () => {
    mockFetchJson({ "/api/membership-ops/households": households });
    setSession({ id: 1, isSysadmin: true });
    const { unmount } = renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");
    expect(screen.queryByRole("button", { name: /Download current members/ })).not.toBeInTheDocument();
    unmount();

    setSession({ id: 1, isBoardMember: true });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");
    expect(screen.getByRole("button", { name: /Download current members/ })).toBeInTheDocument();
  });

  it("offers the year's renewal beside Revoke only on a lapsed active household", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 500 });
    mockFetchJson({
      "/api/membership-ops/households": {
        ...households,
        households: [
          { ...households.households[0], validUntil: "2026-08-01T00:00:00.000Z" },
          { ...households.households[0], id: 3, name: "The Currents", validUntil: "2099-08-01T00:00:00.000Z" },
        ],
      },
    });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");

    expect(screen.getAllByRole("button", { name: "Revoke Membership" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Open renewal 2026-2027" })).toHaveLength(1);
  });

  it("offers a sysadmin the lapsed row's Open renewal, but not a Grant that maps a payment", async () => {
    setSession({ id: 1, isSysadmin: true, householdId: 500 });
    const lapsed = { ...households.households[0], validUntil: "2026-08-01T00:00:00.000Z" };
    mockFetchJson({
      "/api/membership-ops/households": {
        ...households,
        households: [lapsed, { ...lapsed, id: 4, name: "The Payables", awaitingPayment: true }],
      },
    });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Payables");

    expect(screen.getAllByRole("button", { name: "Open renewal 2026-2027" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Grant 2026-2027" })).not.toBeInTheDocument();
  });

  it("loads and renders households with membership status", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);

    expect(await screen.findByText("The Smiths")).toBeInTheDocument();
    expect(screen.getByText("The Joneses")).toBeInTheDocument();
    expect(screen.getByText("Yes")).toBeInTheDocument();
    expect(screen.getByText("No")).toBeInTheDocument();
  });

  it("filters households by name", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");

    fireEvent.change(screen.getByPlaceholderText("Filter by household or person name, email, or ID"), {
      target: { value: "Jones" },
    });

    expect(screen.queryByText("The Smiths")).not.toBeInTheDocument();
    expect(screen.getByText("The Joneses")).toBeInTheDocument();
  });

  const answerRevoke = (message: string) => {
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Response(JSON.stringify(init?.method === "POST" ? { success: true, message } : households)),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  };

  const revokeSmiths = async () => {
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");
    fireEvent.click(screen.getByRole("button", { name: "Revoke Membership" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "Moved away" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke Membership" }));
    await waitFor(() => expect(notificationsStore.getState().notifications).toHaveLength(1));
    return notificationsStore.getState().notifications[0];
  };

  it("says no change was needed when the route revoked nothing", async () => {
    setSession({ id: 1, isSysadmin: true });
    answerRevoke("No change needed");
    const shown = await revokeSmiths();
    expect(shown).toMatchObject({ message: "No change needed: this household is no longer active.", color: "yellow" });
  });

  it("revokes an active membership", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = answerRevoke("Membership deactivated");
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");

    fireEvent.click(screen.getByRole("button", { name: "Revoke Membership" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText(/^Reason/)).toHaveValue("");
    expect(within(dialog).getByRole("button", { name: "Revoke Membership" })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "  Moved away  " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke Membership" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/households",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ householdId: 1, active: false, reason: "Moved away" }),
        }),
      ),
    );
    await waitFor(() => expect(notificationsStore.getState().notifications).toHaveLength(1));
    const shown = notificationsStore.getState().notifications[0];
    expect(shown).toMatchObject({ message: "Membership revoked.", color: "green", role: "status" });
    expect(shown.autoClose).not.toBe(false);
  });

  it("shows the route's words when a revoke is refused, and re-reads the list once on success", async () => {
    setSession({ id: 1, isSysadmin: true });
    let refuse = true;
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify(refuse ? { error: "That household has an open review." } : {}), { status: refuse ? 409 : 200 })
        : new Response(JSON.stringify(households)),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");

    const revoke = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Revoke Membership" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "Moved away" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Revoke Membership" }));
    };
    await revoke();
    await waitFor(() =>
      expect(notificationsStore.getState().notifications[0]).toMatchObject({ message: "That household has an open review.", color: "red", autoClose: false }),
    );

    refuse = false;
    const reads = () => fetchMock.mock.calls.filter(([, init]) => init?.method === undefined).length;
    const before = reads();
    await revoke();
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it("starts a lapsed household's revoke reason at \"payment lapsed\", which the Board can edit", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 500 });
    const fetchMock = mockFetchJson({
      "/api/membership-ops/households": {
        ...households,
        households: [{ ...households.households[0], validUntil: "2026-08-01T00:00:00.000Z" }],
      },
    });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("Lapsed");

    fireEvent.click(screen.getByRole("button", { name: "Revoke Membership" }));
    const dialog = await screen.findByRole("dialog");
    const reason = within(dialog).getByLabelText(/^Reason/);
    expect(reason).toHaveValue("payment lapsed");
    expect(within(dialog).getByRole("button", { name: "Revoke Membership" })).toBeEnabled();

    fireEvent.change(reason, { target: { value: "payment lapsed; no reply to two emails" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke Membership" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/households",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ householdId: 1, active: false, reason: "payment lapsed; no reply to two emails" }),
        }),
      ),
    );
  });

  it("denies with a required reason", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 500 });
    const fetchMock = mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Joneses");

    fireEvent.click(screen.getAllByRole("button", { name: "Deny Membership" })[1]);
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Deny Membership" });
    expect(within(dialog).getByLabelText(/^Reason/)).toHaveValue("");
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "   " } });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "Safeguarding concern" } });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/households",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ householdId: 2, deny: true, reason: "Safeguarding concern" }),
        }),
      ),
    );
  });

  it("restores with a required reason, and shows a refusal as a red chip that stays", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 500 });
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ error: "Refund the recorded payment first." }), { status: 409 })
        : new Response(JSON.stringify({
          households: [{ ...households.households[1], orgMembership: { status: "DENIED" } }],
          grantYears: households.grantYears,
        })),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("Denied");

    fireEvent.click(screen.getByRole("button", { name: "Restore Access" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Restore Access" })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "Appeal upheld" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore Access" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/households",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ householdId: 2, deny: false, reason: "Appeal upheld" }) }),
      ),
    );
    await waitFor(() =>
      expect(notificationsStore.getState().notifications[0]).toMatchObject({ message: "Refund the recorded payment first.", color: "red", autoClose: false }),
    );
  });

  it("posts the year on the button pressed, with a required reason", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Joneses");

    fireEvent.click(screen.getByRole("button", { name: "Open application 2026-2027" }));
    const reasonInput = await screen.findByLabelText(/^Reason/);
    expect(screen.getByRole("button", { name: "Open application" })).toBeDisabled();
    fireEvent.change(reasonInput, { target: { value: "Paid by check" } });
    fireEvent.click(screen.getByRole("button", { name: "Open application" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/households",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ householdId: 2, year: 2026, expectedStatus: "NONE", reason: "Paid by check", acknowledgeYearMismatch: false }),
        }),
      ),
    );
  });

  it("posts the household status the row showed with the grant", async () => {
    setSession({ id: 1, isSysadmin: true });
    const revoked = { ...households, households: [{ ...households.households[1], orgMembership: { status: "REVOKED" } }] };
    const fetchMock = mockFetchJson({ "/api/membership-ops/households": revoked });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Joneses");

    fireEvent.click(screen.getByRole("button", { name: "Open application 2026-2027" }));
    fireEvent.change(await screen.findByLabelText(/^Reason/), { target: { value: "Paid by check" } });
    fireEvent.click(screen.getByRole("button", { name: "Open application" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/households",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ householdId: 2, year: 2026, expectedStatus: "REVOKED", reason: "Paid by check", acknowledgeYearMismatch: false }),
        }),
      ),
    );
  });

  it("disables Grant for a board member's OWN household (conflict of interest)", async () => {
    setSession({ id: 99, isBoardMember: true, householdId: 2 }); // same household as The Joneses (id 2)
    mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Joneses");

    expect(screen.getByRole("button", { name: "Open application 2026-2027" })).toBeDisabled();
  });

  it("keeps Grant enabled for a board member in a different household", async () => {
    setSession({ id: 99, isBoardMember: true, householdId: 500 });
    mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Joneses");

    expect(screen.getByRole("button", { name: "Open application 2026-2027" })).toBeEnabled();
  });

  it("flags a household whose member has an undeliverable email", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/households": {
        households: [
          {
            id: 3,
            name: "The Bounces",
            orgMembership: { status: "ACTIVE" },
            householdMembers: [{ id: 30, name: "Bo Bounce", email: "bo@example.com", isBoardMember: false, emailUndeliverableAt: "2026-07-01T00:00:00.000Z" }],
          },
          ...households.households,
        ],
      },
    });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Bounces");

    // Household-level flag next to the name, and the per-member marker in the list.
    expect(screen.getByText("✉ Broken email")).toBeInTheDocument();
    expect(screen.getByText("✉ undeliverable")).toBeInTheDocument();
    // Households with all-deliverable emails carry neither.
    expect(screen.getAllByText("✉ Broken email")).toHaveLength(1);
  });

  it("labels a household that said it won't renew with the year and the date it said so", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({
      "/api/membership-ops/households": {
        ...households,
        households: [{ ...households.households[0], notRenewing: { year: 2026, since: "2026-07-03T15:00:00.000Z" } }, households.households[1]],
      },
    });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");

    expect(screen.getByText(/Not renewing 2026-2027 · said .*2026/)).toBeInTheDocument();
    expect(screen.getAllByText(/Not renewing/)).toHaveLength(1);
  });

  it("navigates to the add-participant page for a household", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Smiths");

    fireEvent.click(screen.getAllByRole("button", { name: "+ Add Person" })[0]);

    expect(router.push).toHaveBeenCalledWith("/membership-ops/people/new?householdId=1");
  });

  describe("the Show archived households switch", () => {
    const archived = {
      ...households,
      households: [...households.households, {
        id: 3, name: "The Gones", archivedAt: "2026-11-01T00:00:00.000Z", orgMembership: null,
        householdMembers: [{ id: 30, name: "Al Gone", email: "al@example.com", isBoardMember: false }],
      }],
    };

    it("starts off and asks for live households only", async () => {
      setSession({ id: 1, isBoardMember: true });
      const fetchMock = mockFetchJson({ "/api/membership-ops/households": households });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      expect(screen.getByRole("switch", { name: "Show archived households" })).not.toBeChecked();
      expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContainEqual(expect.stringContaining("includeArchived"));
      expect(screen.queryByText("Archived")).not.toBeInTheDocument();
    });

    it("on, lists archived households marked Archived, opening their page and offering no changes", async () => {
      setSession({ id: 1, isBoardMember: true });
      mockFetchJson({
        "/api/membership-ops/households?includeArchived=1": archived,
        "/api/membership-ops/households": households,
      });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      fireEvent.click(screen.getByRole("switch", { name: "Show archived households" }));

      const row = (await screen.findByText("The Gones")).closest("tr")!;
      expect(within(row).getByText("Archived")).toBeInTheDocument();
      expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Open to unarchive"]);
      fireEvent.click(within(row).getByRole("button", { name: "Open to unarchive" }));
      expect(router.push).toHaveBeenCalledWith("/membership-ops/households/3");
    });
  });

  it("links a household's name to its page", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ "/api/membership-ops/households": households });
    renderWithProviders(<AdminHouseholdsPage />);
    expect(await screen.findByRole("link", { name: "The Smiths" })).toHaveAttribute("href", expect.stringMatching(/^\/membership-ops\/households\/\d+$/));
  });

  it("shows no Grant when no year can be granted (no boundary set)", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ "/api/membership-ops/households": { ...households, grantYears: [] } });
    renderWithProviders(<AdminHouseholdsPage />);
    await screen.findByText("The Joneses");

    expect(screen.queryByRole("button", { name: /^(Grant|Open)/ })).not.toBeInTheDocument();
  });

  describe("names the effect a click will have", () => {
    const grantYears = [{ year: 2026, label: "2026-2027" }];
    const lapsed = { ...households.households[0], validUntil: "2026-08-01T00:00:00.000Z" };
    const rows = [
      { ...lapsed, id: 4, name: "The Payables", awaitingPayment: true },
      { ...lapsed, id: 5, name: "The Renewers" },
      { ...households.households[1], id: 6, name: "The Joiners" },
    ];

    const confirmOn = async (rowName: string, control: string, confirm: string, serverMessage?: string) => {
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(JSON.stringify(init?.method === "POST" ? (serverMessage ? { message: serverMessage } : {}) : { households: rows, grantYears })),
      );
      global.fetch = fetchMock as unknown as typeof fetch;
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText(rowName);

      const row = screen.getByText(rowName).closest("tr") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: control }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(control)).toBeInTheDocument();
      fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "Board decision" } });
      fireEvent.click(within(dialog).getByRole("button", { name: confirm }));
      await waitFor(() => expect(notificationsStore.getState().notifications).toHaveLength(1));
      return notificationsStore.getState().notifications[0];
    };

    it("labels each row by what it will do: Grant only where an application awaits payment", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      mockFetchJson({ "/api/membership-ops/households": { households: rows, grantYears } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Joiners");

      const control = (name: string) => within(screen.getByText(name).closest("tr") as HTMLElement).getByRole("button", { name: /^(Grant|Open) / });
      expect(control("The Payables")).toHaveTextContent("Grant 2026-2027");
      expect(control("The Renewers")).toHaveTextContent("Open renewal 2026-2027");
      expect(control("The Joiners")).toHaveTextContent("Open application 2026-2027");
    });

    it("confirms a grant as Granted", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      const shown = await confirmOn("The Payables", "Grant 2026-2027", "Grant");
      expect(shown).toMatchObject({ message: "Granted 2026-2027.", color: "green" });
    });

    it("confirms an opened renewal without saying Granted", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      const shown = await confirmOn("The Renewers", "Open renewal 2026-2027", "Open renewal");
      expect(shown).toMatchObject({ message: "Renewal opened.", color: "green" });
    });

    it("confirms an opened application without saying Granted", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      const shown = await confirmOn("The Joiners", "Open application 2026-2027", "Open application");
      expect(shown).toMatchObject({ message: "Application opened.", color: "green" });
    });

    it("shows the server's words for the effect it took", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      const message = "Renewal opened: the family completes it, then grant once it reaches payment.";
      const shown = await confirmOn("The Renewers", "Open renewal 2026-2027", "Open renewal", message);
      expect(shown).toMatchObject({ message });
    });
  });

  describe("a revoked household that already completed a year", () => {
    const YEARS = [{ year: 2026, label: "2026-2027" }, { year: 2027, label: "2027-2028" }];
    const revoked = { ...households.households[1], orgMembership: { status: "REVOKED" }, reactivatesYear: 2026, lastRevoke: { at: "2026-12-20T18:00:00.000Z", by: "Pat Board", reason: "broke the safety rules" } };
    const board = { id: 1, isBoardMember: true, householdId: 500 };
    const show = async (household: object, { grantYears = YEARS.slice(0, 1), session = board }: { grantYears?: typeof YEARS; session?: Parameters<typeof setSession>[0] } = {}) => {
      setSession(session);
      mockFetchJson({ "/api/membership-ops/households": { households: [household], grantYears } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Joneses");
    };
    const controls = () => screen.queryAllByRole("button", { name: /^(Grant|Granted|Reactivate|Open application) / }).map((b) => b.textContent);

    it("says Reactivate, explains it, and asks the server for exactly that", async () => {
      setSession(board);
      const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(JSON.stringify(init?.method === "POST" ? {} : { households: [revoked], grantYears: YEARS.slice(0, 1) })),
      );
      global.fetch = fetchMock as unknown as typeof fetch;
      renderWithProviders(<AdminHouseholdsPage />);

      fireEvent.click(await screen.findByRole("button", { name: "Reactivate 2026-2027" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/active again now.*no new application and no payment/)).toBeInTheDocument();
      expect(within(dialog).getByText("Revoked 12/20/2026 by Pat Board. Reason: broke the safety rules")).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Reactivate" })).toBeDisabled();
      fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "revoked by mistake" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Reactivate" }));

      await waitFor(() => expect(notificationsStore.getState().notifications).toHaveLength(1));
      expect(notificationsStore.getState().notifications[0]).toMatchObject({ message: "Reactivated 2026-2027.", color: "green" });
      const posted = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
      expect(JSON.parse(String(posted?.[1]?.body))).toMatchObject({ householdId: 2, year: 2026, expectedStatus: "REVOKED", reactivate: true, reason: "revoked by mistake" });
    });

    it("says Open application where no year is completed", async () => {
      await show({ ...revoked, reactivatesYear: null });
      expect(controls()).toEqual(["Open application 2026-2027"]);
    });

    it("in the renewal window, reactivates the year in progress and grants the coming year's payable renewal", async () => {
      await show({ ...revoked, awaitingPayment: true, awaitingPaymentYear: 2027 }, { grantYears: YEARS });
      expect(controls()).toEqual(["Reactivate 2026-2027", "Grant 2027-2028"]);
      for (const name of controls()) expect(screen.getByRole("button", { name: name! })).toBeEnabled();
    });

    it("offers only the coming year when that is the one completed", async () => {
      await show({ ...revoked, reactivatesYear: 2027, settledForComingYear: true }, { grantYears: YEARS });
      expect(controls()).toEqual(["Reactivate 2027-2028"]);
      expect(screen.getByRole("button", { name: "Reactivate 2027-2028" })).toBeEnabled();
    });

    it.each(["PENDING_RENEWAL", "PENDING_EXTERNAL_ACTION", "PENDING_BG_CLEARANCE"])("stays enabled while another year's renewal is at %s", async (applicationStep) => {
      await show({ ...revoked, applicationStep }, { grantYears: YEARS });
      expect(controls()).toEqual(["Reactivate 2026-2027"]);
      expect(screen.getByRole("button", { name: "Reactivate 2026-2027" })).toBeEnabled();
    });

    it("grants the year in progress its own payable application when only the coming year is completed", async () => {
      await show({ ...revoked, reactivatesYear: 2027, settledForComingYear: true, awaitingPayment: true, awaitingPaymentYear: 2026 }, { grantYears: YEARS });
      expect(controls()).toEqual(["Grant 2026-2027", "Reactivate 2027-2028"]);
    });

    it("is disabled for the Board member's own household", async () => {
      await show(revoked, { session: { ...board, householdId: 2 } });
      expect(screen.getByRole("button", { name: "Reactivate 2026-2027" })).toBeDisabled();
    });

    it("is not offered to a sysadmin who is not on the Board", async () => {
      await show(revoked, { session: { id: 1, isSysadmin: true, householdId: 500 } });
      expect(controls()).toEqual([]);
    });
  });

  describe("the year Open application names", () => {
    const YEARS = [{ year: 2026, label: "2026-2027" }, { year: 2027, label: "2027-2028" }];
    const NONE = { ...households.households[1], orgMembership: null };
    const REVOKED = { ...households.households[1], orgMembership: { status: "REVOKED" } };
    const controls = () => screen.queryAllByRole("button", { name: /^(Grant|Granted|Reactivate|Open application|Open renewal) / }).map((b) => b.textContent);
    const show = async (household: object, grantYears = YEARS) => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      const fetchMock = mockFetchJson({ "/api/membership-ops/households": { households: [household], grantYears } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText(/^The (Joneses|Smiths)$/);
      return fetchMock;
    };

    it.each([
      ["no membership, outside the window", NONE, YEARS.slice(0, 1), 2026, "2026-2027"],
      ["revoked, outside the window", REVOKED, YEARS.slice(0, 1), 2026, "2026-2027"],
      ["no membership, inside the window", NONE, YEARS, 2027, "2027-2028"],
      ["revoked, inside the window", REVOKED, YEARS, 2027, "2027-2028"],
    ])("%s: the button, the dialog and the request agree", async (_case, household, grantYears, year, label) => {
      const fetchMock = await show(household, grantYears);
      expect(controls()).toEqual([`Open application ${label}`]);

      fireEvent.click(screen.getByRole("button", { name: `Open application ${label}` }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(`Open application ${label}`)).toBeInTheDocument();
      expect(within(dialog).getByText(new RegExp(`grant ${label} once it reaches payment`))).toBeInTheDocument();
      fireEvent.change(within(dialog).getByLabelText(/^Reason/), { target: { value: "New family" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Open application" }));

      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/membership-ops/households",
          expect.objectContaining({ method: "POST", body: expect.stringContaining(`"householdId":2,"year":${year},`) }),
        ),
      );
    });

    it("shows Open application, not Granted, on a revoked household that paid for the coming year but can't be reactivated", async () => {
      await show({ ...REVOKED, settledForComingYear: true });
      expect(controls()).toEqual(["Open application 2027-2028"]);
    });

    it("shows only Granted while the paid application for the coming year waits for its check", async () => {
      await show({ ...NONE, settledForComingYear: true, applicationStep: "PENDING_BG_CLEARANCE" });
      expect(controls()).toEqual(["Granted 2027-2028"]);
    });

    it("offers no Open renewal inside the window, even on a lapsed household", async () => {
      await show({ ...households.households[0], validUntil: "2020-08-01T00:00:00.000Z" });
      expect(controls()).toEqual([]);
    });
  });

  describe("disables the control where the server would refuse it", () => {
    const grantYears = [{ year: 2026, label: "2026-2027" }];
    const lapsed = { ...households.households[0], validUntil: "2026-08-01T00:00:00.000Z" };
    const control = (name: string) => within(screen.getByText(name).closest("tr") as HTMLElement).getByRole("button", { name: /^(Grant|Open) / });

    it("at an application step before payment, naming the step", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      mockFetchJson({ "/api/membership-ops/households": { grantYears, households: [
        { ...households.households[1], id: 6, name: "The Intakes", applicationStep: "INTAKE" },
        { ...lapsed, id: 7, name: "The Unconfirmed", applicationStep: "PENDING_RENEWAL" },
      ] } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Intakes");

      expect(control("The Intakes")).toBeDisabled();
      expect(control("The Intakes")).toHaveAttribute("title", "The household's application is at INTAKE; it can be granted once it reaches payment.");
      expect(control("The Unconfirmed")).toBeDisabled();
      expect(control("The Unconfirmed")).toHaveAttribute("title", "The household's application is at PENDING_RENEWAL; it can be granted once it reaches payment.");
    });

    it("on a staff account's household, saying staff households can't be granted membership", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      mockFetchJson({ "/api/membership-ops/households": { grantYears, households: [
        { ...households.households[1], id: 8, name: "The Front Desk", householdMembers: [{ id: 80, name: "Front Desk", email: `front-desk@${ORG_DOMAIN}`, isBoardMember: false }] },
      ] } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Front Desk");

      expect(control("The Front Desk")).toBeDisabled();
      expect(control("The Front Desk")).toHaveAttribute("title", "Staff households can't be granted membership.");
    });

    it("on Open renewal while the live year has no store product, and only there", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 500 });
      mockFetchJson({ "/api/membership-ops/households": { grantYears, renewalProductMissing: "2026-2027", households: [
        { ...lapsed, id: 5, name: "The Renewers" },
        { ...lapsed, id: 4, name: "The Payables", awaitingPayment: true },
        { ...households.households[1], id: 6, name: "The Joiners" },
      ] } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Renewers");

      expect(control("The Renewers")).toHaveTextContent("Open renewal 2026-2027");
      expect(control("The Renewers")).toBeDisabled();
      expect(control("The Renewers")).toHaveAttribute("title", "No membership product is set for 2026-2027, so the family couldn't pay. Set it in membership settings before opening a renewal.");
      expect(control("The Payables")).toHaveTextContent("Grant 2026-2027");
      expect(control("The Payables")).toBeEnabled();
      expect(control("The Joiners")).toBeEnabled();
    });
  });

  describe("the coming year's Grant", () => {
    const YEAR = "Grant 2026-2027";
    const COMING = "Grant 2027-2028";
    const grantYears = [{ year: 2026, label: "2026-2027" }, { year: 2027, label: "2027-2028" }];
    // The Smiths are renewing and The Joneses joining; both await payment.
    const inSeason = {
      households: households.households.map((h) => ({ ...h, awaitingPayment: true })),
      grantYears,
    };

    it("is hidden outside the renewal window: only the year in progress shows", async () => {
      setSession({ id: 1, isBoardMember: true });
      mockFetchJson({ "/api/membership-ops/households": { ...inSeason, grantYears: grantYears.slice(0, 1) } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      expect(screen.getAllByRole("button", { name: YEAR })).toHaveLength(2);
      expect(screen.queryByRole("button", { name: COMING })).not.toBeInTheDocument();
    });

    it("shows both years to a joining and a renewing household awaiting payment", async () => {
      setSession({ id: 1, isBoardMember: true });
      mockFetchJson({ "/api/membership-ops/households": inSeason });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      expect(screen.getAllByRole("button", { name: YEAR })).toHaveLength(2);
      expect(screen.getAllByRole("button", { name: COMING })).toHaveLength(2);
    });

    it("offers no certifying Grant to a sysadmin who is not on the Board", async () => {
      setSession({ id: 1, isSysadmin: true });
      mockFetchJson({ "/api/membership-ops/households": inSeason });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      expect(screen.queryByRole("button", { name: YEAR })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: COMING })).not.toBeInTheDocument();
    });

    it("warns when the year differs from the application's, and grants only once that is acknowledged", async () => {
      setSession({ id: 1, isBoardMember: true });
      const applied2026 = { ...inSeason, households: inSeason.households.map((h) => ({ ...h, awaitingPaymentYear: 2026 })) };
      const fetchMock = mockFetchJson({ "/api/membership-ops/households": applied2026 });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      fireEvent.click(screen.getAllByRole("button", { name: COMING })[0]);
      fireEvent.change(await screen.findByLabelText(/^Reason/), { target: { value: "Mapped a store payment" } });
      expect(screen.getByText("This application is for 2026-2027. You are recording a payment for 2027-2028.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Grant" })).toBeDisabled();

      fireEvent.click(screen.getByRole("checkbox", { name: "I understand the year doesn't match the application" }));
      fireEvent.click(screen.getByRole("button", { name: "Grant" }));

      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/membership-ops/households",
          expect.objectContaining({ method: "POST", body: JSON.stringify({ householdId: 1, year: 2027, expectedStatus: "ACTIVE", reason: "Mapped a store payment", acknowledgeYearMismatch: true }) }),
        ),
      );
    });

    it("opens a modal requiring a reason, then posts that year", async () => {
      setSession({ id: 1, isBoardMember: true });
      const fetchMock = mockFetchJson({ "/api/membership-ops/households": inSeason });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      fireEvent.click(screen.getAllByRole("button", { name: COMING })[0]);

      // Mantine's `required` prop appends a visible " *" to the label text.
      const reasonInput = await screen.findByLabelText(/^Reason/);
      expect(screen.getByRole("button", { name: "Grant" })).toBeDisabled();

      fireEvent.change(reasonInput, { target: { value: "Family paid cash at the front desk" } });
      fireEvent.click(screen.getByRole("button", { name: "Grant" }));

      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/membership-ops/households",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ householdId: 1, year: 2027, expectedStatus: "ACTIVE", reason: "Family paid cash at the front desk", acknowledgeYearMismatch: false }),
          }),
        ),
      );
    });

    it("disables it once the live year is settled", async () => {
      setSession({ id: 1, isBoardMember: true });
      mockFetchJson({
        "/api/membership-ops/households": {
          grantYears,
          households: [{ ...households.households[0], settledForComingYear: true }, inSeason.households[1]],
        },
      });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      expect(screen.getByRole("button", { name: "Granted 2027-2028" })).toBeDisabled();
      expect(screen.getByRole("button", { name: COMING })).toBeEnabled();
    });

    it("hides it for a board member's OWN household (conflict of interest)", async () => {
      setSession({ id: 99, isBoardMember: true, householdId: 2 }); // same household as The Joneses (id 2)
      mockFetchJson({ "/api/membership-ops/households": inSeason });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Joneses");

      expect(screen.getAllByRole("button", { name: COMING })).toHaveLength(1);
    });

    it("hides it when no application awaits payment", async () => {
      setSession({ id: 1, isBoardMember: true });
      mockFetchJson({ "/api/membership-ops/households": { ...households, grantYears } });
      renderWithProviders(<AdminHouseholdsPage />);
      await screen.findByText("The Smiths");

      expect(screen.queryByRole("button", { name: COMING })).not.toBeInTheDocument();
    });
  });
});
