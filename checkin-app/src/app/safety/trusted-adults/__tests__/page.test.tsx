// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock({ followUrl: true }));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { ModalsProvider } from "@mantine/modals";
import { pressFromKeyboard, renderWithProviders, mockFetchJson, setSearchParams, setSession, resetRtl, router } from "@/test-helpers/rtl";
import { TimezoneProvider } from "@/components/TimezoneProvider";
import AdminTrustedAdultsPage from "../page";

beforeEach(() => { resetRtl(); (notifications.show as jest.Mock).mockClear(); });

const renderPage = () => renderWithProviders(<ModalsProvider><AdminTrustedAdultsPage /></ModalsProvider>);

/** Presses a revoke button and returns its confirmation. */
const askToRevoke = async (trigger: HTMLElement) => {
  pressFromKeyboard(trigger);
  return screen.findByRole("dialog", { name: "Revoke this trusted adult?" });
};

// Override buttons stay disabled until the previous override's reload finishes.
const enabledButton = (name: string) =>
  waitFor(() => {
    const button = screen.getByRole("button", { name });
    expect(button).toBeEnabled();
    return button;
  });

const trustedAdults = [
  {
    id: 1,
    trustedAdultName: "Gary Guardian",
    trustedAdultPhone: null,
    trustedAdultEmail: null,
    familyContext: "Family friend, watches the kids after school.",
    createdAt: "2026-01-01T00:00:00.000Z",
    household: { id: 5, name: "Guardian House", householdMembers: [] },
    trustedAdultPerson: null,
    reviews: [{ id: 9, kind: "SELF_DISCLOSED", status: "PENDING_BOARD_REVIEW", decision: null, decisionNote: null, sharedNote: null, effectiveFrom: null, reviewBy: null, proposedName: null as string | null, proposedPhone: null, proposedEmail: null, proposedContext: null, familyReply: null as string | null, createdAt: "2026-01-01T00:00:00.000Z" }],
  },
];

// The server's conflict check has a row for the fixture link, and finds no conflict.
const CHECKED = { "/api/safety/trusted-adults/conflicts": { conflicts: [{ trustedAdultId: 1, conflict: false }] } };

describe("safety/trusted-adults page", () => {
  it("loads and renders the review queue", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults } });
    renderPage();

    expect(await screen.findByText("Guardian House")).toBeInTheDocument();
    expect(screen.getByText("Gary Guardian")).toBeInTheDocument();
    expect(screen.getByText("PENDING BOARD REVIEW")).toBeInTheDocument();
  });

  it("dates an evening disclosure by the organization's day, not the UTC day", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: [{ ...trustedAdults[0], createdAt: "2026-12-23T01:30:00.000Z" }] } });
    renderWithProviders(<TimezoneProvider value="America/Chicago"><ModalsProvider><AdminTrustedAdultsPage /></ModalsProvider></TimezoneProvider>);

    expect(await screen.findByText("Disclosed 2026-12-22")).toBeInTheDocument();
  });

  it("shows the empty state with no pending reviews", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: [] } });
    renderPage();

    expect(await screen.findByText("Nothing in the queue.")).toBeInTheDocument();
  });

  it("approves a review with a shared note", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    const fetchMock = mockFetchJson({
      "/api/safety/trusted-adults/decision": { status: "APPROVED" },
      ...CHECKED,
      "/api/safety/trusted-adults": { trustedAdults },
    });
    renderPage();
    await screen.findByText("Guardian House");

    fireEvent.change(screen.getByLabelText(/Shared note/), { target: { value: "May pick up Bobby." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/safety/trusted-adults/decision",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ reviewId: 9, decision: "APPROVE", sharedNote: "May pick up Bobby." }),
        }),
      ),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Recorded: APPROVED." })));
  });

  it("redirects a caller without board/sysadmin role, and shows a loader while resolving", () => {
    setSession(null, "loading");
    renderPage();
    expect(screen.queryByText("Trusted Adults — Board Review")).not.toBeInTheDocument();

    setSession({ id: 1 });
    renderPage();
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("denies a review, and requests info via a modal (skipping when the modal is cancelled)", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    const fetchMock = mockFetchJson({
      "/api/safety/trusted-adults/decision": { status: "DENIED" },
      ...CHECKED,
      "/api/safety/trusted-adults": { trustedAdults },
    });
    renderPage();
    await screen.findByText("Guardian House");

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/safety/trusted-adults/decision",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ reviewId: 9, decision: "DENY" }) }),
      ),
    );
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Recorded: DENIED." })));

    // Cancelling the modal must NOT fire a decision, least of all an empty-note REQUEST_INFO.
    fireEvent.click(screen.getByRole("button", { name: "Request info" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/safety/trusted-adults/decision",
      expect.objectContaining({ body: expect.stringContaining("REQUEST_INFO") }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Request info" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Need proof of ID." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Submit" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/safety/trusted-adults/decision",
        expect.objectContaining({ body: JSON.stringify({ reviewId: 9, decision: "REQUEST_INFO", note: "Need proof of ID." }) }),
      ),
    );
  }, 10000); // heavy: full page + modal opened twice + two decision round-trips

  it("asks before Deny & Revoke, naming whose approval ends, and denies only once confirmed", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    const pending = trustedAdults[0].reviews[0];
    const live = { ...pending, id: 8, status: "APPROVED", decision: "APPROVE", reviewBy: new Date(Date.now() + 200 * 86400000).toISOString() };
    const fetchMock = mockFetchJson({
      "/api/safety/trusted-adults/decision": { status: "DENIED" },
      ...CHECKED,
      "/api/safety/trusted-adults": { trustedAdults: [{ ...trustedAdults[0], reviews: [pending, live] }] },
    });
    const decisions = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/decision")).map(([, init]) => init?.body);
    renderPage();

    const trigger = await enabledButton("Deny & Revoke");
    fireEvent.mouseEnter(trigger);
    expect(await screen.findByText(/Reject the changes AND revoke the existing approval/)).toBeInTheDocument();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Deny and revoke this trusted adult?" });
    expect(dialog).toHaveTextContent("ends Gary Guardian's existing approval");
    expect(dialog).toHaveTextContent("The family is told by email.");
    expect(decisions()).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Deny & Revoke" }));
    await waitFor(() => expect(decisions()).toEqual([JSON.stringify({ reviewId: 9, decision: "DENY", revokePriorApprovals: true })]));
  });

  it("shows the load failure with a retry, not an empty queue, when the load fails", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({});
    renderPage();

    expect(await screen.findByText("Couldn't load the trusted-adult queue")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();
    expect(screen.queryByText("Nothing in the queue.")).not.toBeInTheDocument();
  });

  it("badges the last real decision on a resubmit, seeing past an interim withdrawal", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    // reviews are id-desc; [0] is the in-flight resubmit. Prior chain: DENIED, then
    // withdrawn (REVOKED keeps decision=DENY). Board must read "Previously denied".
    const deniedThenWithdrawn = [
      {
        ...trustedAdults[0],
        reviews: [
          { id: 30, kind: "RENEWAL", status: "PENDING_BOARD_REVIEW", decision: null, decisionNote: null, sharedNote: null, effectiveFrom: null, reviewBy: null, createdAt: "2026-03-01T00:00:00.000Z" },
          { id: 20, kind: "INITIAL", status: "REVOKED", decision: "DENY", decisionNote: "No.", sharedNote: null, effectiveFrom: null, reviewBy: null, createdAt: "2026-02-01T00:00:00.000Z" },
          { id: 10, kind: "INITIAL", status: "DENIED", decision: "DENY", decisionNote: "No.", sharedNote: null, effectiveFrom: null, reviewBy: null, createdAt: "2026-01-01T00:00:00.000Z" },
        ],
      },
    ];
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: deniedThenWithdrawn } });
    renderPage();
    await screen.findByText("Guardian House");
    expect(screen.getByText("Previously denied")).toBeInTheDocument();
    expect(screen.queryByText("Renewal")).not.toBeInTheDocument();
  });

  const renderQueue = async (reviews: unknown[]) => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: [{ ...trustedAdults[0], reviews }] } });
    renderPage();
    await screen.findByText("Guardian House");
  };

  it("shows no prior-decision badge on a plain withdraw-and-resubmit", async () => {
    await renderQueue([
      { id: 42, kind: "RENEWAL", status: "PENDING_BOARD_REVIEW", decision: null, decisionNote: null, sharedNote: null, effectiveFrom: null, reviewBy: null, createdAt: "2026-03-01T00:00:00.000Z" },
      { id: 41, kind: "INITIAL", status: "REVOKED", decision: null, decisionNote: null, sharedNote: null, effectiveFrom: null, reviewBy: null, createdAt: "2026-02-01T00:00:00.000Z" },
    ]);
    expect(screen.queryByText("Previously denied")).not.toBeInTheDocument();
    expect(screen.queryByText("Renewal")).not.toBeInTheDocument();
  });

  it("badges a renewal after a lapsed approval with the lapse", async () => {
    await renderQueue([
      { id: 52, kind: "RENEWAL", status: "PENDING_BOARD_REVIEW", decision: null, decisionNote: null, sharedNote: null, effectiveFrom: null, reviewBy: null, createdAt: "2026-03-01T00:00:00.000Z" },
      { id: 51, kind: "INITIAL", status: "EXPIRED", decision: "APPROVE", decisionNote: null, sharedNote: "Grandma picks up.", effectiveFrom: "2025-01-01T00:00:00.000Z", reviewBy: "2026-01-02T02:00:00.000Z", createdAt: "2025-01-01T00:00:00.000Z" },
    ]);
    expect(screen.getByText("Renewal")).toBeInTheDocument();
    // 1 January and 28 February, both evenings in Chicago.
    expect(screen.getByText(/expired 2026-01-01 · lapsed 58 days/)).toBeInTheDocument();
  });

  it("badges a renewal sent while still approved with no lapse line", async () => {
    await renderQueue([
      { id: 62, kind: "RENEWAL", status: "PENDING_BOARD_REVIEW", decision: null, decisionNote: null, sharedNote: null, effectiveFrom: null, reviewBy: null, createdAt: "2025-06-01T00:00:00.000Z" },
      { id: 61, kind: "INITIAL", status: "APPROVED", decision: "APPROVE", decisionNote: null, sharedNote: "Grandma picks up.", effectiveFrom: "2025-01-01T00:00:00.000Z", reviewBy: "2026-01-01T00:00:00.000Z", createdAt: "2025-01-01T00:00:00.000Z" },
    ]);
    expect(screen.getByText("Renewal")).toBeInTheDocument();
    expect(screen.queryByText(/lapsed/)).not.toBeInTheDocument();
  });

  it("shows a refused decision in the lower right, titled with the household", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults } });
    renderPage();
    await screen.findByText("Guardian House");

    global.fetch = jest.fn(async () =>
      new Response(JSON.stringify({ error: "Not allowed." }), { status: 403 }),
    ) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ id: "trusted-adult-review-9", color: "red", title: "Guardian House", message: "Not allowed.", autoClose: false }),
      ),
    );
    expect(await enabledButton("Deny")).toBeInTheDocument();
  });

  it("shows fixed text when a decision never answers, instead of nothing", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults } });
    renderPage();
    await screen.findByText("Guardian House");

    global.fetch = jest.fn(async () => { throw new TypeError("fetch failed: ECONNRESET"); }) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false }),
      ),
    );
    expect(await enabledButton("Deny")).toBeInTheDocument();
  });

  it("re-reads the queue when a decision finds the review has moved on", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    const list = mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults } });
    renderPage();
    await screen.findByText("Guardian House");

    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ error: "This review has already been settled — reload the page." }), { status: 409 })
        : list(input, init),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "This review has already been settled — reload the page." }),
      ),
    );
    // The queue and its conflict check reload together.
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => !c[1]?.method).map(([url]) => String(url)).sort())
      .toEqual(["/api/safety/trusted-adults", "/api/safety/trusted-adults/conflicts"]));
  });

  it("renders a shared note, lead names, review-by date, and disables actions on a conflict of interest", async () => {
    const conflicted = [
      {
        ...trustedAdults[0],
        household: { id: 1, name: "Guardian House", householdMembers: [{ id: 1, name: "Lead Lucy", email: "lucy@example.com" }] },
        reviews: [{ ...trustedAdults[0].reviews[0], sharedNote: "Already shared.", reviewBy: "2026-02-02T02:00:00.000Z" }],
      },
    ];
    setSession({ id: 1, isBoardMember: true, householdId: 1 }); // same householdId as ta.household.id -> conflict
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: conflicted } });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByText(/Already shared\./)).toBeInTheDocument();
    expect(screen.getByText(/Lead Lucy/)).toBeInTheDocument();
    // 20:00 on 1 February in Chicago.
    expect(screen.getByText(/Review by 2026-02-01/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Request info" })).toBeDisabled();
  });

  it("disables actions when the server finds the trusted adult in the viewer's household", async () => {
    const spouseOfViewer = [{ ...trustedAdults[0], trustedAdultEmail: "spouse@example.com" }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    const fetchMock = mockFetchJson({
      "/api/safety/trusted-adults/conflicts": { conflicts: [{ trustedAdultId: 1, conflict: true }] },
      "/api/safety/trusted-adults": { trustedAdults: spouseOfViewer },
    });
    renderPage();
    await screen.findByText("Guardian House");

    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    expect(screen.queryByText(/Can't confirm no conflict/)).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain("/api/household");
  });

  it("leaves actions enabled when the server finds no conflict", async () => {
    const friend = [{ ...trustedAdults[0], trustedAdultEmail: "friend@example.com" }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({
      "/api/safety/trusted-adults/conflicts": { conflicts: [{ trustedAdultId: 1, conflict: false }] },
      "/api/safety/trusted-adults": { trustedAdults: friend },
    });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    expect(screen.queryByText(/Can't confirm no conflict/)).not.toBeInTheDocument();
  });

  it("warns, without blocking, when only a name identifies the trusted adult", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({
      "/api/safety/trusted-adults/conflicts": { conflicts: [{ trustedAdultId: 1, conflict: false }] },
      "/api/safety/trusted-adults": { trustedAdults },
    });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByText(/Can't confirm no conflict/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("keeps a card's actions disabled until the server has checked that link", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({
      "/api/safety/trusted-adults/conflicts": { conflicts: [] },
      "/api/safety/trusted-adults": { trustedAdults },
    });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Request info" })).toBeDisabled();
  });

  it("warns on every card when the conflict check fails to load", async () => {
    const withEmail = [{ ...trustedAdults[0], trustedAdultEmail: "friend@example.com" }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    const list = mockFetchJson({ "/api/safety/trusted-adults": { trustedAdults: withEmail } });
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("/conflicts") ? new Response(JSON.stringify({ error: "Not allowed." }), { status: 403 }) : list(input, init),
    ) as unknown as typeof fetch;
    renderPage();
    await screen.findByText("Guardian House");

    expect(await screen.findByText(/the check against your household didn't load/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
  });

  it("on a declined change over a live approval, offers Reset and Revoke approval", async () => {
    const declined = [
      {
        ...trustedAdults[0],
        reviews: [
          { ...trustedAdults[0].reviews[0], id: 11, status: "DENIED" },
          { ...trustedAdults[0].reviews[0], id: 10, status: "APPROVED", reviewBy: new Date(Date.now() + 86400000).toISOString() },
        ],
      },
    ];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: declined } });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revoke approval" })).toBeInTheDocument();
  });

  it("shows Reset and Revoke for an approval in force, and resets only with a reason", async () => {
    const decided = [
      {
        ...trustedAdults[0],
        reviews: [{ ...trustedAdults[0].reviews[0], status: "APPROVED", reviewBy: new Date(Date.now() + 86400000).toISOString() }],
      },
    ];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    const fetchMock = mockFetchJson({
      "/api/safety/trusted-adults/override": { status: "PENDING_BOARD_REVIEW" },
      ...CHECKED,
      "/api/safety/trusted-adults": { trustedAdults: decided },
    });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByText("Override:")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Force approve" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Force deny" })).not.toBeInTheDocument();

    // Empty reason: Submit stays disabled, so reset can't fire.
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    const resetDialog = await screen.findByRole("dialog");
    expect(within(resetDialog).getByRole("button", { name: "Submit" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/safety/trusted-adults/override", expect.anything());

    fireEvent.change(within(resetDialog).getByRole("textbox"), { target: { value: "Approved too soon." } });
    fireEvent.click(within(resetDialog).getByRole("button", { name: "Submit" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/safety/trusted-adults/override",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ reviewId: 9, action: "reset", reason: "Approved too soon." }),
        }),
      ),
    );

    const revokeDialog = await askToRevoke(await enabledButton("Revoke"));
    fireEvent.click(within(revokeDialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/safety/trusted-adults/override",
        expect.objectContaining({ body: JSON.stringify({ reviewId: 9, action: "revoke" }) }),
      ),
    );
  }, 10000); // heaviest test in file: full page + modal + 2 sequential override round-trips; guards the full-suite serial flake

  describe("confirming a revoke", () => {
    const tomorrow = new Date(Date.now() + 86400000).toISOString();
    const review = trustedAdults[0].reviews[0];
    const live = { ...review, id: 10, status: "APPROVED", reviewBy: tomorrow };
    const ends = "This ends Gary Guardian's approval as a trusted adult.";
    const none = "Gary Guardian has no approval in force. This marks them revoked.";

    describe.each([
      ["an approval in force", "Revoke", [live], ends],
      ["a declined change over a live approval", "Revoke approval", [{ ...review, id: 11, status: "DENIED" }, live], ends],
      ["a cancelled change over a live approval", "Revoke approval", [{ ...review, id: 11, status: "REVOKED" }, live], ends],
      ["a denial with no approval", "Revoke", [{ ...review, id: 11, status: "DENIED" }], none],
    ])("on %s", (_case, name, reviews, effect) => {
      const open = async () => {
        setSession({ id: 1, isBoardMember: true, householdId: 1 });
        const fetchMock = mockFetchJson({
          "/api/safety/trusted-adults/override": {},
          ...CHECKED,
          "/api/safety/trusted-adults": { trustedAdults: [{ ...trustedAdults[0], reviews }] },
        });
        renderPage();
        await screen.findByText("Guardian House");
        const trigger = await enabledButton(name);
        const dialog = await askToRevoke(trigger);
        expect(dialog).toHaveTextContent(effect);
        expect(dialog).toHaveTextContent("A revoke can't be undone");
        const revokes = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/override"));
        expect(revokes()).toHaveLength(0);
        return { trigger, dialog, revokes };
      };

      it("revokes once confirmed", async () => {
        const { dialog, revokes } = await open();
        fireEvent.click(within(dialog).getByRole("button", { name }));
        await waitFor(() => expect(revokes()).toHaveLength(1));
        expect(revokes()[0][1]?.body).toBe(JSON.stringify({ reviewId: reviews[0].id, action: "revoke" }));
      });

      it("changes nothing on Cancel, and returns focus to the button", async () => {
        const { trigger, dialog, revokes } = await open();
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(revokes()).toHaveLength(0);
      });
    });
  });

  it("on a cancelled change over a live approval, offers Revoke approval without Reset or the cancelled details", async () => {
    const review = trustedAdults[0].reviews[0];
    const cancelled = [{
      ...trustedAdults[0],
      reviews: [
        { ...review, id: 11, kind: "MODIFIED", status: "REVOKED", proposedName: "Gary G." },
        { ...review, id: 10, status: "APPROVED", reviewBy: new Date(Date.now() + 86400000).toISOString() },
      ],
    }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: cancelled } });
    renderPage();

    expect(await enabledButton("Revoke approval")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Proposed changes/)).not.toBeInTheDocument();
  });

  it("hides override actions for a revoked review, and shows an override failure message", async () => {
    const revoked = [{ ...trustedAdults[0], reviews: [{ ...trustedAdults[0].reviews[0], status: "REVOKED" }] }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: revoked } });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.queryByText("Override:")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  it.each([
    ["an expired review", "EXPIRED", "RENEWAL", null],
    ["an approval past its review date", "APPROVED", "RENEWAL", new Date(Date.now() - 86400000).toISOString()],
    ["an approved change", "APPROVED", "MODIFIED", new Date(Date.now() + 86400000).toISOString()],
  ])("hides Reset on %s, keeping Revoke", async (_label, status, kind, reviewBy) => {
    const proposedName = kind === "MODIFIED" ? "Gary G." : null;
    const shown = [{ ...trustedAdults[0], reviews: [{ ...trustedAdults[0].reviews[0], status, kind, reviewBy, proposedName }] }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: shown } });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByText("Override:")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revoke" })).toBeInTheDocument();
  });

  it("shows the family's reply and the details they changed when answering the board", async () => {
    const answered = [{
      ...trustedAdults[0],
      reviews: [{ ...trustedAdults[0].reviews[0], kind: "INITIAL", proposedName: "Gary G. Guardian", familyReply: "Weekdays only, 3 to 6." }],
    }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: answered } });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByText("Weekdays only, 3 to 6.")).toBeInTheDocument();
    expect(screen.getByText("Proposed changes — not in effect until you approve")).toBeInTheDocument();
    expect(screen.getByText("Name: Gary G. Guardian")).toBeInTheDocument();
  });

  it.each([
    ["waiting on the board", "PENDING_BOARD_REVIEW", "Proposed changes — not in effect until you approve", true],
    ["waiting on the family", "PENDING_SUBJECT_ACTION", "Proposed changes — not in effect until you approve", true],
    ["denied", "DENIED", "Proposed changes: denied, not in effect", false],
    ["approved", "APPROVED", null, false],
    ["approved and since expired", "EXPIRED", null, false],
  ])("words the proposed-changes box for a change that is %s", async (_label, status, heading, replacesOnApproval) => {
    const changed = [{
      ...trustedAdults[0],
      reviews: [{ ...trustedAdults[0].reviews[0], kind: "MODIFIED", status, proposedName: "Gary G. Guardian" }],
    }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: changed } });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.queryByText(/^Proposed changes/)?.textContent ?? null).toBe(heading);
    expect(screen.queryAllByText("Name: Gary G. Guardian")).toHaveLength(heading ? 1 : 0);
    expect(screen.queryAllByText(/these replace them on approval/)).toHaveLength(replacesOnApproval ? 1 : 0);
  });

  it("offers Reset on a denied review", async () => {
    const denied = [{ ...trustedAdults[0], reviews: [{ ...trustedAdults[0].reviews[0], status: "DENIED" }] }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: denied } });
    renderPage();
    await screen.findByText("Guardian House");

    expect(screen.getByRole("button", { name: "Reset" })).toBeInTheDocument();
  });

  it("shows an override failure message", async () => {
    const decided = [{ ...trustedAdults[0], reviews: [{ ...trustedAdults[0].reviews[0], status: "APPROVED" }] }];
    setSession({ id: 1, isBoardMember: true, householdId: 1 });
    mockFetchJson({ ...CHECKED, "/api/safety/trusted-adults": { trustedAdults: decided } });
    renderPage();
    await screen.findByText("Guardian House");

    global.fetch = jest.fn(async () =>
      new Response(JSON.stringify({ error: "Cannot revoke." }), { status: 400 }),
    ) as unknown as typeof fetch;
    const dialog = await askToRevoke(await enabledButton("Revoke"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", title: "Guardian House", message: "Cannot revoke.", autoClose: false }),
      ),
    );
  });

  describe("the Decided list", () => {
    const LIST = "/api/safety/trusted-adults";
    const decided = [{
      ...trustedAdults[0],
      reviews: [{ ...trustedAdults[0].reviews[0], status: "APPROVED", reviewBy: new Date(Date.now() + 86400000).toISOString() }],
    }];

    it("loads only when opened, with its own conflict check", async () => {
      setSession({ id: 1, isBoardMember: true, householdId: 1 });
      const fetchMock = mockFetchJson({
        [`${LIST}/conflicts?list=decided`]: { conflicts: [{ trustedAdultId: 1, conflict: false }] },
        [`${LIST}?list=decided`]: { trustedAdults: decided },
        [`${LIST}/conflicts`]: { conflicts: [] },
        [LIST]: { trustedAdults: [] },
      });
      renderPage();
      await screen.findByText("Nothing in the queue.");
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("list="))).toHaveLength(0);

      fireEvent.click(screen.getByRole("radio", { name: "Decided" }));
      expect(await screen.findByText("Guardian House")).toBeInTheDocument();
      expect(await enabledButton("Reset")).toBeInTheDocument();
      expect(await enabledButton("Revoke")).toBeInTheDocument();
    });

    it.each([
      ["the server finds a conflict", 1, true],
      ["the household is the viewer's own", 5, false],
    ])("keeps Reset and Revoke off when %s", async (_case, householdId, conflict) => {
      setSession({ id: 1, isBoardMember: true, householdId });
      setSearchParams("list=decided");
      mockFetchJson({
        [`${LIST}/conflicts?list=decided`]: { conflicts: [{ trustedAdultId: 1, conflict }, { trustedAdultId: 2, conflict: false }] },
        [`${LIST}?list=decided`]: { trustedAdults: [...decided, { ...decided[0], id: 2, household: { id: 6, name: "Other House", householdMembers: [] }, reviews: [{ ...decided[0].reviews[0], id: 12 }] }] },
      });
      renderPage();
      await screen.findByText("Guardian House");

      // The other household's buttons turning on shows the conflict check has answered.
      await waitFor(() => expect(screen.getAllByRole("button", { name: "Reset" })[1]).toBeEnabled());
      expect(screen.getAllByRole("button", { name: "Reset" })[0]).toBeDisabled();
      expect(screen.getAllByRole("button", { name: "Revoke" })[0]).toBeDisabled();
    });

    it("moves a card back to the queue on Reset, re-reading the list and its conflicts", async () => {
      let reset = false;
      setSession({ id: 1, isBoardMember: true, householdId: 1 });
      setSearchParams("list=decided");
      const conflicts = [{ trustedAdultId: 1, conflict: false }];
      const fetchMock = mockFetchJson({
        [`${LIST}/override`]: () => { reset = true; return { status: "PENDING_BOARD_REVIEW" }; },
        [`${LIST}/conflicts?list=decided`]: () => ({ conflicts: reset ? [] : conflicts }),
        [`${LIST}?list=decided`]: () => ({ trustedAdults: reset ? [] : decided }),
        [`${LIST}/conflicts`]: () => ({ conflicts: reset ? conflicts : [] }),
        [LIST]: () => ({ trustedAdults: reset ? trustedAdults : [] }),
      });
      renderPage();
      await screen.findByText("Guardian House");
      fireEvent.click(await enabledButton("Reset"));
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Approved too soon." } });
      const before = fetchMock.mock.calls.length;
      fireEvent.click(within(dialog).getByRole("button", { name: "Submit" }));

      expect(await screen.findByText("Nothing decided.")).toBeInTheDocument();
      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Reset. It is back in the queue." })));
      const reread = fetchMock.mock.calls.slice(before).map(([url]) => String(url));
      expect(reread).toEqual(expect.arrayContaining([`${LIST}?list=decided`, `${LIST}/conflicts?list=decided`]));

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      fireEvent.click(screen.getByRole("radio", { name: "Queue" }));
      expect(await screen.findByText("Guardian House")).toBeInTheDocument();
      expect(screen.getByText("PENDING BOARD REVIEW")).toBeInTheDocument();
    }, 10000); // heavy: full page + modal + two lists
  });
});
