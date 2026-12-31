// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { act, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { pressFromKeyboard, renderWithProviders, mockFetchJson, setSession, resetRtl, router } from "@/test-helpers/rtl";
import { notifications } from "@mantine/notifications";
import { pinTimezone } from "@/test-helpers/tz";
import { jsonBody } from "@/test-helpers/jsonBody";
import MergeParticipants from "../page";
import { HOUSEHOLD_LEAD_WITH_OTHERS_CODE } from "@/lib/person/merge/mergeRefusalCodes";

beforeEach(() => { resetRtl(); (notifications.show as jest.Mock).mockClear(); (notifications.hide as jest.Mock).mockClear(); });

const participantA = {
  id: 1, name: "Alice Adams", email: "alice@example.com", phone: null, googleId: "g1",
  _count: { visits: 5, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
  household: { id: 10, name: "Adams House", householdMembers: [{ id: 1 }] },
};
const participantB = {
  id: 2, name: "Bob Adams", email: "bob@example.com", phone: null, googleId: null,
  _count: { visits: 0, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
  household: null,
};

function mockRoutes() {
  return mockFetchJson({
    "/api/membership-ops/people/merge/analyze": { participants: [participantA, participantB] },
    "/api/membership-ops/people/merge": { success: true },
    "/api/people/search?q=Alice": { people: [participantA] },
    "/api/people/search?q=Bob": { people: [participantB] },
  });
}

async function selectBoth() {
  fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Alice" } });
  fireEvent.click(await screen.findByText("Alice Adams", { exact: false }));

  // Box A is now a selected card, so only box B's search input remains.
  fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "Bob" } });
  fireEvent.click(await screen.findByText("Bob Adams", { exact: false }));
}

describe("membership-ops/people/merge page", () => {
  pinTimezone();

  it("searches, selects two participants, and analyzes them", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);

    await selectBoth();

    expect(await screen.findByText("Keep and augment")).toBeInTheDocument();
    expect(screen.getByText("Merge and delete")).toBeInTheDocument();
    // Alice scores higher (visits + googleId) so she's recommended to keep.
    expect(screen.getByRole("button", { name: "Proceed to Preview" })).toBeInTheDocument();
  });

  it("picks a search result from the keyboard", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);
    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Alice" } });
    pressFromKeyboard(await screen.findByRole("button", { name: /Alice Adams/ }));
    expect(await screen.findByRole("button", { name: "Change" })).toBeInTheDocument();
  });

  it("renders multiple search results fully, not clipped to a sliver", async () => {
    // The merge page's search dropdown must not be clipped by an ancestor Card's default
    // overflow:hidden. All results must render, not just the first.
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/people/search?q=Sam": {
        people: [
          { id: 50, name: "Sam One", email: "sam1@example.com" },
          { id: 51, name: "Sam Two", email: "sam2@example.com" },
          { id: 52, name: "Sam Three", email: "sam3@example.com" },
        ],
      },
    });
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Sam" } });

    expect(await screen.findByText("Sam One", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("Sam Two", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("Sam Three", { exact: false })).toBeInTheDocument();
  });

  it("raises an error chip that waits to be dismissed when the search fails, and retries", async () => {
    setSession({ id: 1, isSysadmin: true });
    let searches = 0;
    const answers = mockFetchJson({});
    answers.mockImplementation(async () => {
      searches += 1;
      const ok = searches > 1;
      const body = ok ? { people: [participantA] } : { error: "Search is unavailable." };
      return { ok, status: ok ? 200 : 500, json: async () => body, text: async () => JSON.stringify(body) } as Response;
    });
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Alice" } });

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ id: "merge-search-Person 1", color: "red", autoClose: false }),
    ));
    expect(screen.queryByText("Alice Adams", { exact: false })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry search" }));

    expect(await screen.findByText("Alice Adams", { exact: false })).toBeInTheDocument();
    await waitFor(() => expect(notifications.hide).toHaveBeenCalledWith("merge-search-Person 1"));
    expect(screen.queryByRole("button", { name: "Retry search" })).not.toBeInTheDocument();
  });

  it.each([
    ["a block", { membershipBlock: { aAsKeeper: "Application #7 is still open.", bAsKeeper: null } }, "Application #7 is still open."],
    ["a collision", { collisions: [{ type: "openVisit", message: "Both have an open building visit." }] }, "Both have an open building visit."],
  ])("says why on %s, and offers no field choices or preview", async (_label, analysis, reason) => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": { participants: [participantA, participantB], ...analysis },
      "/api/people/search?q=Alice": { people: [participantA] },
      "/api/people/search?q=Bob": { people: [participantB] },
    });
    renderWithProviders(<MergeParticipants />);

    await selectBoth();

    expect(await screen.findByText(reason, { exact: false })).toBeInTheDocument();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Proceed to Preview" })).toBeDisabled();
  });

  it.each([
    ["says swapping clears a block when the swapped merge isn't blocked", null],
    ["doesn't say so when the swapped merge is blocked too", "That household needs its lead."],
  ])("%s", async (_label, swappedBlock) => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": { participants: [participantA, participantB], membershipBlock: { aAsKeeper: "Nobody would be left.", bAsKeeper: swappedBlock } },
      "/api/people/search?q=Alice": { people: [participantA] },
      "/api/people/search?q=Bob": { people: [participantB] },
    });
    renderWithProviders(<MergeParticipants />);

    await selectBoth();

    expect(await screen.findByText("Nobody would be left.", { exact: false })).toBeInTheDocument();
    expect(screen.queryAllByText("Swapping which record is kept clears this.", { exact: false })).toHaveLength(swappedBlock ? 0 : 1);
  });

  describe("which household the preview says the person ends up in", () => {
    type Member = { id: number; isHouseholdLead?: boolean };
    const adams = (...householdMembers: Member[]) => ({ id: 10, name: "Adams House", householdMembers });
    const baker = (...householdMembers: Member[]) => ({ id: 20, name: "Baker House", householdMembers });
    const aliceLeads = { id: 1, isHouseholdLead: true };
    const bobLeads = { id: 2, isHouseholdLead: true };
    const spouseLeads = { id: 3, isHouseholdLead: true };

    it.each([
      ["the kept record's, leaving the one they led with a spouse", adams(aliceLeads), baker(bobLeads, spouseLeads),
        "This person ends up in Adams House and leaves Baker House, which they will no longer lead."],
      ["the kept record's, leaving one they didn't lead", adams(aliceLeads), baker({ id: 2 }, spouseLeads),
        "This person ends up in Adams House and leaves Baker House."],
      ["the one both records lead", adams(aliceLeads, bobLeads), adams(aliceLeads, bobLeads),
        "This person stays in Adams House."],
      ["the shared one, no longer as its lead", adams({ id: 1 }, bobLeads, spouseLeads), adams({ id: 1 }, bobLeads, spouseLeads),
        "This person stays in Adams House. They will no longer be its lead, because the kept record isn't one."],
    ])("%s", async (_label, aliceHousehold, bobHousehold, text) => {
      setSession({ id: 1, isSysadmin: true });
      mockFetchJson({
        "/api/membership-ops/people/merge/analyze": {
          participants: [{ ...participantA, household: aliceHousehold }, { ...participantB, household: bobHousehold }],
          membershipBlock: { aAsKeeper: null, bAsKeeper: null },
        },
        "/api/people/search?q=Alice": { people: [participantA] },
        "/api/people/search?q=Bob": { people: [participantB] },
      });
      renderWithProviders(<MergeParticipants />);
      await selectBoth();
      fireEvent.click(await screen.findByRole("button", { name: "Proceed to Preview" }));

      await screen.findByText("Preview & Confirm Merge");
      expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toContain(text);
    });
  });

  it("names the colliding attestation ids from the analysis", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": {
        participants: [participantA, participantB],
        collisions: [
          { type: "bgAttestationSubject", message: "One reviewer attested both records.", attestationIds: [31, 32] },
          { type: "openVisit", message: "Both have an open building visit." },
        ],
      },
      "/api/people/search?q=Alice": { people: [participantA] },
      "/api/people/search?q=Bob": { people: [participantB] },
    });
    renderWithProviders(<MergeParticipants />);
    await selectBoth();

    expect(await screen.findByText(/One reviewer attested both records\. Attestation IDs: 31, 32\./)).toBeInTheDocument();
    expect(screen.getByText("Both have an open building visit.")).toBeInTheDocument();
  });

  describe("background-check notice in the preview", () => {
    async function openPreview(bgNotice: unknown) {
      setSession({ id: 1, isSysadmin: true });
      mockFetchJson({
        "/api/membership-ops/people/merge/analyze": { participants: [participantA, participantB], bgNotice },
        "/api/people/search?q=Alice": { people: [participantA] },
        "/api/people/search?q=Bob": { people: [participantB] },
      });
      renderWithProviders(<MergeParticipants />);
      await selectBoth();
      fireEvent.click(await screen.findByRole("button", { name: "Proceed to Preview" }));
      await screen.findByText("Preview & Confirm Merge");
    }

    it("names the date for the kept record's direction, without blocking", async () => {
      await openPreview({ aAsKeeper: { date: "2026-03-05T00:00:00.000Z" }, bAsKeeper: null });
      const notice = screen.getByRole("alert");
      expect(notice).toHaveTextContent("3/5/2026");
      expect(screen.getByRole("button", { name: /Confirm Merge/ })).toBeEnabled();
    });

    it("shows nothing when the kept record's date stands", async () => {
      await openPreview({ aAsKeeper: null, bAsKeeper: { date: "2026-03-05T00:00:00.000Z" } });
      expect(screen.queryByText("Background-check date will change")).not.toBeInTheDocument();
    });
  });

  describe("a merge that leaves the merged-away record's household empty", () => {
    const loneB = { ...participantB, household: { id: 20, name: "Bob's House", householdMembers: [{ id: 2 }] } };
    const ARCHIVE = "/api/membership-ops/households/20/archive";

    async function mergeLoneB(session: { id: number; isSysadmin?: boolean; isBoardMember?: boolean }, archiveAnswer: Response) {
      setSession(session);
      const respond = (body: unknown) => ({ ok: true, status: 200, ...jsonBody(body) }) as Response;
      const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("q=Alice")) return respond({ people: [participantA] });
        if (url.includes("q=Bob")) return respond({ people: [loneB] });
        if (url.includes("/analyze")) return respond({ participants: [participantA, loneB] });
        if (url === ARCHIVE) return archiveAnswer;
        return respond({ success: true });
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      renderWithProviders(<MergeParticipants />);
      await selectBoth();
      fireEvent.click(await screen.findByRole("button", { name: "Proceed to Preview" }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm Merge & Delete" }));
      await screen.findByText("Merge Successful!");
      const post = fetchMock.mock.calls.find(([url]) => url === "/api/membership-ops/people/merge") as unknown as [string, RequestInit];
      expect(Object.keys(JSON.parse(post[1].body as string))).toEqual(["keepId", "mergeId", "fieldChoices"]);
      return fetchMock;
    }
    async function mergeThenPrompt(archiveAnswer: Response) {
      const fetchMock = await mergeLoneB({ id: 1, isBoardMember: true }, archiveAnswer);
      expect(screen.getByText("Bob's House has nobody in it now. Archive it?")).toBeInTheDocument();
      return fetchMock;
    }
    const archived = { ok: true, status: 200, ...jsonBody({ id: 20 }) } as Response;

    it("offers no archive to a sysadmin who is not on the Board", async () => {
      const fetchMock = await mergeLoneB({ id: 1, isSysadmin: true }, archived);
      expect(screen.queryByText("Bob's House has nobody in it now. Archive it?")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Archive" })).not.toBeInTheDocument();
      expect(fetchMock.mock.calls.some(([url]) => url === ARCHIVE)).toBe(false);
    });

    it("archives the household through the Board's archive route when accepted", async () => {
      const fetchMock = await mergeThenPrompt(archived);
      fireEvent.click(screen.getByRole("button", { name: "Archive" }));
      expect(await screen.findByText("Bob's House is archived.")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith(ARCHIVE, expect.objectContaining({ method: "POST" }));
    });

    it("leaves the household alone when declined", async () => {
      const fetchMock = await mergeThenPrompt(archived);
      fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
      expect(screen.queryByText("Bob's House has nobody in it now. Archive it?")).not.toBeInTheDocument();
      expect(fetchMock.mock.calls.some(([url]) => url === ARCHIVE)).toBe(false);
      expect(screen.getByText("Merge Successful!")).toBeInTheDocument();
    });

    it("shows a refused archive's reason and keeps the merge done", async () => {
      const refusal = "This household has an application with a payment recorded.";
      await mergeThenPrompt({ ok: false, status: 409, ...jsonBody({ error: refusal }) } as Response);
      fireEvent.click(screen.getByRole("button", { name: "Archive" }));
      expect(await screen.findByText(/This household has an application with a payment recorded\..*The merge is done\./)).toBeInTheDocument();
      expect(screen.getByText("Merge Successful!")).toBeInTheDocument();
    });
  });

  it("offers no archive when the merge empties no household", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    fireEvent.click(await screen.findByRole("button", { name: "Proceed to Preview" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Merge & Delete" }));
    await screen.findByText("Merge Successful!");
    expect(screen.queryByRole("button", { name: "Archive" })).not.toBeInTheDocument();
  });

  it("previews and confirms the merge", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockRoutes();
    renderWithProviders(<MergeParticipants />);

    await selectBoth();
    await screen.findByText("Keep and augment");

    fireEvent.click(screen.getByRole("button", { name: "Proceed to Preview" }));
    expect(await screen.findByText("Preview & Confirm Merge")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/people/merge",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ keepId: 1, mergeId: 2, fieldChoices: { name: "keep", identity: "keep" } }),
        }),
      ),
    );
    expect(await screen.findByText("Merge Successful!")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back to People" }));
    expect(router.push).toHaveBeenCalledWith("/membership-ops/people");
  });

  describe("an analysis response for a pair no longer selected", () => {
    const participantC = {
      id: 3, name: "Carol Clark", email: "carol@example.com", phone: null, googleId: null,
      _count: { visits: 0, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: null,
    };

    // Holds the Alice + Bob analysis open until the returned function is called.
    function mockSlowFirstAnalysis() {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const respond = (body: unknown) => ({ ok: true, ...jsonBody(body) }) as Response;
      const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("q=Alice")) return respond({ people: [participantA] });
        if (url.includes("q=Bob")) return respond({ people: [participantB] });
        if (url.includes("q=Carol")) return respond({ people: [participantC] });
        if (url.includes("analyze?a=1&b=2")) {
          await held;
          return respond({ participants: [participantA, participantB] });
        }
        if (url.includes("analyze?a=1&b=3")) return respond({ participants: [participantA, participantC] });
        return respond({ success: true });
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      return { fetchMock, release };
    }

    const changeSecondPerson = () => fireEvent.click(screen.getAllByRole("button", { name: "Change" })[1]);

    it("leaves the confirm step naming the person the POST merges", async () => {
      setSession({ id: 1, isSysadmin: true });
      const { fetchMock, release } = mockSlowFirstAnalysis();
      renderWithProviders(<MergeParticipants />);

      await selectBoth();
      changeSecondPerson();
      fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "Carol" } });
      fireEvent.click(await screen.findByText("Carol Clark", { exact: false }));
      await screen.findByText("Carol Clark (ID: 3)");

      await act(async () => { release(); });

      fireEvent.click(screen.getByRole("button", { name: "Proceed to Preview" }));
      await screen.findByText("Preview & Confirm Merge");
      const named = screen.getByText(/will be deleted, and an archive of the record/).querySelector("strong")?.textContent;

      fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));
      await screen.findByText("Merge Successful!");
      const post = fetchMock.mock.calls.find(([url]) => url === "/api/membership-ops/people/merge") as unknown as [string, RequestInit];
      const { keepId, mergeId } = JSON.parse(post[1].body as string);

      expect({ named, keepId, mergeId }).toEqual({ named: "Carol Clark", keepId: 1, mergeId: 3 });
    });

    it("offers no merge while the second person is unpicked", async () => {
      setSession({ id: 1, isSysadmin: true });
      const { release } = mockSlowFirstAnalysis();
      renderWithProviders(<MergeParticipants />);

      await selectBoth();
      expect(screen.getByText("Analyzing people...")).toBeInTheDocument();
      changeSecondPerson();
      expect(screen.queryByText("Analyzing people...")).not.toBeInTheDocument();

      await act(async () => { release(); });

      expect(screen.queryByRole("button", { name: "Proceed to Preview" })).not.toBeInTheDocument();
    });
  });

  it("keeps the higher-scoring second selection, formats a raw phone, shows Household: None, and swaps kept/merged", async () => {
    const zack = {
      id: 30, name: "Zack Zero", email: null, phone: null, googleId: null,
      _count: { visits: 0, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: null,
    };
    const belle = {
      id: 31, name: "Belle Best", email: "belle@example.com", phone: "5125551234", googleId: "g31",
      _count: { visits: 3, rawBadgeLogs: 1, programParticipants: 1, programVolunteers: 0 },
      household: null,
    };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": { participants: [zack, belle] },
      "/api/people/search?q=Zack": { people: [zack] },
      "/api/people/search?q=Belle": { people: [belle] },
    });
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Zack" } });
    fireEvent.click(await screen.findByText("Zack Zero", { exact: false }));
    fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "Belle" } });
    fireEvent.click(await screen.findByText("Belle Best", { exact: false }));

    await screen.findByText("Keep and augment");
    // Belle out-scores Zack (visits/badges/programs/email/google), so she's kept
    // even though she was the second one selected.
    const belleCard = screen.getByText("Belle Best (ID: 31)").closest(".mantine-Card-root") as HTMLElement;
    expect(within(belleCard).getByText("Keep and augment")).toBeInTheDocument();
    expect(within(belleCard).getByText(/512-555-1234/)).toBeInTheDocument();
    expect(within(belleCard).getByText(/Google Auth: Yes/)).toBeInTheDocument();

    const zackCard = screen.getByText("Zack Zero (ID: 30)").closest(".mantine-Card-root") as HTMLElement;
    expect(within(zackCard).getByText("Merge and delete")).toBeInTheDocument();
    expect(within(zackCard).getByText(/Household: None/)).toBeInTheDocument();
    expect(within(zackCard).getByText(/Google Auth: No/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Swap Kept / Merged" }));
    expect(within(zackCard).getByText("Keep and augment")).toBeInTheDocument();
    expect(within(belleCard).getByText("Merge and delete")).toBeInTheDocument();
  });

  it("lets you change a selected participant back to search", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Alice" } });
    fireEvent.click(await screen.findByText("Alice Adams", { exact: false }));
    expect(screen.getByText("Alice Adams", { exact: false })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getAllByPlaceholderText("Search by name, email, or ID...")).toHaveLength(2);
    // The re-shown search box still has "Alice" as its value, which re-triggers the
    // search effect; let that settle so it doesn't leak an unawaited update.
    expect(await screen.findByText("Alice Adams", { exact: false })).toBeInTheDocument();
  });

  it("shows a failure message when analysis throws", async () => {
    setSession({ id: 1, isSysadmin: true });
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("q=Alice")) return { ok: true, ...jsonBody({ people: [participantA] }) } as Response;
      if (url.includes("q=Bob")) return { ok: true, ...jsonBody({ people: [participantB] }) } as Response;
      if (url.includes("merge/analyze")) throw new Error("boom");
      return { ok: false, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    renderWithProviders(<MergeParticipants />);

    await selectBoth();
    expect(await screen.findByText("Couldn't load the merge analysis")).toBeInTheDocument();
    expect(screen.getByText("Couldn't reach the server. Check your connection and try again.")).toBeInTheDocument();
    expect(screen.queryByText("boom")).not.toBeInTheDocument();
  });

  it("shows a refused analysis in the server's words, and Retry loads it again", async () => {
    setSession({ id: 1, isSysadmin: true });
    const refusal = { error: "Cannot analyze: one of these participants has already been merged." };
    let refuse = true;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("q=Alice")) return { ok: true, ...jsonBody({ people: [participantA] }) } as Response;
      if (url.includes("q=Bob")) return { ok: true, ...jsonBody({ people: [participantB] }) } as Response;
      if (url.includes("merge/analyze")) {
        return refuse
          ? { ok: false, status: 409, ...jsonBody(refusal) } as Response
          : { ok: true, ...jsonBody({ participants: [participantA, participantB] }) } as Response;
      }
      return { ok: false, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    renderWithProviders(<MergeParticipants />);

    await selectBoth();
    expect(await screen.findByText(refusal.error)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Proceed to Preview" })).not.toBeInTheDocument();

    refuse = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Keep and augment")).toBeInTheDocument();
    expect(screen.queryByText(refusal.error)).not.toBeInTheDocument();
  });

  it("shows the server's refusal and disables Proceed when the merge would leave a household with no adult lead", async () => {
    const leo = {
      id: 40, name: "Leo Lead", email: "leo@example.com", phone: "5551234567", googleId: "g40",
      _count: { visits: 0, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: { id: 100, name: "Lead House", householdMembers: [{ id: 40, isHouseholdLead: true }, { id: 41 }] },
    };
    const otto = {
      id: 41, name: "Otto Other", email: "otto@example.com", phone: null, googleId: "g41",
      _count: { visits: 10, rawBadgeLogs: 0, programParticipants: 2, programVolunteers: 0 },
      household: null,
    };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": { participants: [leo, otto], membershipBlock: { aAsKeeper: null, bAsKeeper: "The merge would leave them with no adult lead." } },
      "/api/people/search?q=Leo": { people: [leo] },
      "/api/people/search?q=Otto": { people: [otto] },
    });
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Leo" } });
    fireEvent.click(await screen.findByText("Leo Lead", { exact: false }));
    fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "Otto" } });
    fireEvent.click(await screen.findByText("Otto Other", { exact: false }));

    // Otto out-scores Leo, so Leo (the household lead) is the one slated for deletion.
    expect(await screen.findByText(/would leave them with no adult lead/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Proceed to Preview" })).toBeDisabled();
  });

  it("shows a yellow warning when the merged participant has other household members but isn't the lead", async () => {
    const mia = {
      id: 20, name: "Mia Member", email: "mia@example.com", phone: null, googleId: null,
      _count: { visits: 0, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: { id: 200, name: "Member House", householdMembers: [{ id: 20 }, { id: 21, isHouseholdLead: true }] },
    };
    const hank = {
      id: 21, name: "Hank High", email: "hank@example.com", phone: null, googleId: "g21",
      _count: { visits: 5, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: null,
    };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": { participants: [mia, hank] },
      "/api/people/search?q=Mia": { people: [mia] },
      "/api/people/search?q=Hank": { people: [hank] },
    });
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Mia" } });
    fireEvent.click(await screen.findByText("Mia Member", { exact: false }));
    fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "Hank" } });
    fireEvent.click(await screen.findByText("Hank High", { exact: false }));

    expect(await screen.findByText(/is in a household with others/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Proceed to Preview" })).toBeEnabled();
  });

  it("shows a server error, then a network-error message, when the merge request fails", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    await screen.findByText("Keep and augment");
    fireEvent.click(screen.getByRole("button", { name: "Proceed to Preview" }));
    await screen.findByText("Preview & Confirm Merge");

    global.fetch = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "Cannot merge." }), text: async () => JSON.stringify({ error: "Cannot merge." }) })) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Cannot merge.", autoClose: false })));
    expect(screen.queryByText("Cannot merge.")).not.toBeInTheDocument();

    // Network failure surfaces as a persistent toast, and never leaks the raw JS error text.
    global.fetch = jest.fn(() => Promise.reject(new Error("Connection lost"))) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false })));
    expect(screen.queryByText("Connection lost")).not.toBeInTheDocument();

    global.fetch = jest.fn(() => Promise.reject("not an Error")) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledTimes(3));
  });

  it("clears the selection when the merge is refused with the household-lead code, whatever its wording", async () => {
    setSession({ id: 1, isSysadmin: true });
    const routes = mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    await screen.findByText("Keep and augment");
    fireEvent.click(screen.getByRole("button", { name: "Proceed to Preview" }));
    await screen.findByText("Preview & Confirm Merge");

    const refusal = { error: "Reworded refusal.", code: HOUSEHOLD_LEAD_WITH_OTHERS_CODE };
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => init?.method === "POST"
      ? ({ ok: false, status: 400, json: async () => refusal, text: async () => JSON.stringify(refusal) }) as Response
      : routes(url, init)) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Reworded refusal." })));
    expect(await screen.findAllByPlaceholderText("Search by name, email, or ID...")).toHaveLength(2);
    // The search boxes keep their text and search again; let that settle.
    expect(await screen.findByText("Alice Adams", { exact: false })).toBeInTheDocument();
  });

  it("resets back to the search screen after Merge More", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    await screen.findByText("Keep and augment");
    fireEvent.click(screen.getByRole("button", { name: "Proceed to Preview" }));
    await screen.findByText("Preview & Confirm Merge");
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));
    await screen.findByText("Merge Successful!");

    fireEvent.click(screen.getByRole("button", { name: "Merge More" }));
    expect(screen.getAllByPlaceholderText("Search by name, email, or ID...")).toHaveLength(2);
  });

  it("cancels out of preview mode back to the analysis screen", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    await screen.findByText("Keep and augment");
    fireEvent.click(screen.getByRole("button", { name: "Proceed to Preview" }));
    await screen.findByText("Preview & Confirm Merge");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Keep and augment")).toBeInTheDocument();
  });

  it("renders a radio group only for true conflicts (shared null phone gets no radio)", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    await screen.findByText("Keep and augment");

    // Alice/Bob differ on name; both have an email so the login identity is a
    // conflict too; both share phone: null and have no dateOfBirth.
    const picker = screen.getByText("Resolve conflicting fields").closest(".mantine-Card-root") as HTMLElement;
    expect(within(picker).getByText("Name")).toBeInTheDocument();
    expect(within(picker).getByText("Login identity")).toBeInTheDocument();
    // email/googleId are not their own radios — they sit in "Login identity".
    expect(within(picker).queryByText("Email")).not.toBeInTheDocument();
    expect(within(picker).queryByText("Google Account")).not.toBeInTheDocument();
    expect(within(picker).queryByText("Phone")).not.toBeInTheDocument();
    expect(within(picker).queryByText("Date of Birth")).not.toBeInTheDocument();
  });

  it("defaults each conflict radio to the keeper's value; swapping resets defaults to the new keeper", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    await screen.findByText("Keep and augment");

    // Alice out-scores Bob (visits + googleId), so she's the default keeper. The
    // "keep" radio in each group shows the keeper's value (name + login identity).
    expect(screen.getByRole("radio", { name: "Alice Adams" })).toBeChecked();
    expect(screen.getByRole("radio", { name: /alice@example\.com · Google/ })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Swap Kept / Merged" }));

    expect(screen.getByRole("radio", { name: "Bob Adams" })).toBeChecked();
    expect(screen.getByRole("radio", { name: /bob@example\.com · unverified/ })).toBeChecked();
  });

  it("includes the chosen fieldChoices in the merge POST body", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockRoutes();
    renderWithProviders(<MergeParticipants />);
    await selectBoth();
    await screen.findByText("Keep and augment");

    // Pick the merged-away record's (Bob's) login identity instead of the keeper's default.
    fireEvent.click(screen.getByRole("radio", { name: /bob@example\.com · unverified/ }));

    fireEvent.click(screen.getByRole("button", { name: "Proceed to Preview" }));
    await screen.findByText("Preview & Confirm Merge");
    fireEvent.click(screen.getByRole("button", { name: "Confirm Merge & Delete" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/membership-ops/people/merge",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ keepId: 1, mergeId: 2, fieldChoices: { name: "keep", identity: "merge" } }),
        }),
      ),
    );
  });

  it("shows each side's own login identity (email + Google + verified marker), not 'Connected'", async () => {
    const gia = {
      id: 60, name: "Gia Google", email: "gia@example.com", phone: null, googleId: "g-gia-000000",
      emailVerified: "2026-01-01T00:00:00.000Z",
      _count: { visits: 5, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: null,
    };
    const gary = {
      id: 61, name: "Gary Gmail", email: null, phone: null, googleId: "g-gary-111111",
      emailVerified: null,
      _count: { visits: 0, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: null,
    };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": { participants: [gia, gary] },
      "/api/people/search?q=Gia": { people: [gia] },
      "/api/people/search?q=Gary": { people: [gary] },
    });
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Gia" } });
    fireEvent.click(await screen.findByText("Gia Google", { exact: false }));
    fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "Gary" } });
    fireEvent.click(await screen.findByText("Gary Gmail", { exact: false }));

    await screen.findByText("Keep and augment");
    const picker = screen.getByText("Resolve conflicting fields").closest(".mantine-Card-root") as HTMLElement;
    // Gia has a verified email; Gary has none, so his falls back to the googleId
    // tail and shows unverified — neither says the uninformative "Connected".
    expect(within(picker).getByText(/gia@example\.com · Google/)).toBeInTheDocument();
    expect(within(picker).getByText(/· verified$/)).toBeInTheDocument();
    expect(within(picker).getByText(/…111111 · unverified/)).toBeInTheDocument();
    expect(within(picker).queryByText("Connected")).not.toBeInTheDocument();
  });

  it("wraps a dateOfBirth conflict in a warning alert instead of a plain radio", async () => {
    const dan = {
      id: 70, name: "Dan Date", email: "dan@example.com", phone: null, googleId: "g70",
      dateOfBirth: "1990-01-01",
      _count: { visits: 5, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: null,
    };
    const dot = {
      id: 71, name: "Dot Different", email: "dot@example.com", phone: null, googleId: null,
      dateOfBirth: "2005-06-15",
      _count: { visits: 0, rawBadgeLogs: 0, programParticipants: 0, programVolunteers: 0 },
      household: null,
    };
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/membership-ops/people/merge/analyze": { participants: [dan, dot] },
      "/api/people/search?q=Dan": { people: [dan] },
      "/api/people/search?q=Dot": { people: [dot] },
    });
    renderWithProviders(<MergeParticipants />);

    fireEvent.change(screen.getAllByPlaceholderText("Search by name, email, or ID...")[0], { target: { value: "Dan" } });
    fireEvent.click(await screen.findByText("Dan Date", { exact: false }));
    fireEvent.change(screen.getByPlaceholderText("Search by name, email, or ID..."), { target: { value: "Dot" } });
    fireEvent.click(await screen.findByText("Dot Different", { exact: false }));

    await screen.findByText("Keep and augment");
    const warningText = await screen.findByText(/Different birth dates may mean these are NOT the same person/);
    const alertBox = warningText.closest(".mantine-Alert-root") as HTMLElement;
    expect(alertBox).toBeInTheDocument();
    expect(within(alertBox).getAllByRole("radio")).toHaveLength(2);
    // DOB is a calendar date at UTC midnight: both options must read as their own
    // day, not the day before, even west of UTC.
    expect(alertBox.textContent).toContain("1/1/1990");
    expect(alertBox.textContent).toContain("6/15/2005");
  });

  it("renders nothing for a background-check reviewer who navigates directly", () => {
    setSession({ id: 9, isBackgroundCheckReviewer: true });
    mockRoutes();
    renderWithProviders(<MergeParticipants />);

    expect(screen.queryByPlaceholderText("Search by name, email, or ID...")).not.toBeInTheDocument();
    expect(screen.queryByText("Keep and augment")).not.toBeInTheDocument();
  });
});

describe("a search that answers after a newer one", () => {
  it("keeps the latest query's results when an earlier query answers last", async () => {
    setSession({ id: 1, isSysadmin: true });
    let finishAli: () => void = () => {};
    const answer = (body: unknown) => ({ ok: true, status: 200, ...jsonBody(body) }) as Response;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const q = new URL(String(input), "http://localhost").searchParams.get("q");
      if (q === "Ali") return new Promise<Response>((resolve) => { finishAli = () => resolve(answer({ people: [participantA, participantB] })); });
      return answer({ people: [participantA] });
    }) as unknown as typeof fetch;
    renderWithProviders(<MergeParticipants />);

    const box = screen.getAllByPlaceholderText("Search by name, email, or ID...")[0];
    fireEvent.change(box, { target: { value: "Ali" } });
    fireEvent.change(box, { target: { value: "Alice" } });
    expect(await screen.findByText("Alice Adams", { exact: false })).toBeInTheDocument();

    await act(async () => { finishAli(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByText("Bob Adams", { exact: false })).not.toBeInTheDocument();
  });
});
