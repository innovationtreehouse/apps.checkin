import { act, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications, notificationsStore } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import TrustedAdultPanel from "../TrustedAdultPanel";

beforeEach(() => resetRtl());
afterEach(() => act(() => notifications.clean()));

const shown = () => notificationsStore.getState().notifications;

const trustedAdult = (overrides: Partial<{ id: number; status: string; reviewBy: string }> = {}) => ({
  id: overrides.id ?? 1,
  trustedAdultName: "Jane Doe",
  trustedAdultPhone: "555-010-0000",
  trustedAdultEmail: null,
  familyContext: "Aunt, may pick up the kids.",
  createdAt: "2026-01-01T00:00:00.000Z",
  reviews: [
    {
      id: 1,
      kind: "INITIAL",
      status: overrides.status ?? "APPROVED",
      sharedNote: null,
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      reviewBy: overrides.reviewBy ?? new Date(Date.now() + 200 * 86400000).toISOString(),
      proposedName: null,
      proposedPhone: null,
      proposedEmail: null,
      proposedContext: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ],
});

/** Presses a card's Withdraw and returns the question it asks. */
const askToWithdraw = async (card: HTMLElement) => {
  fireEvent.click(within(card).getByRole("button", { name: "Withdraw" }));
  return screen.findByRole("dialog", { name: "Withdraw this trusted adult?" });
};
const withdraw = async (card: HTMLElement) =>
  fireEvent.click(within(await askToWithdraw(card)).getByRole("button", { name: "Withdraw" }));

describe("TrustedAdultPanel", () => {
  it("offers no same-info resubmit before an approval's expiry warning window", async () => {
    const reviewBy = new Date(Date.now() + 200 * 86400000).toISOString();
    mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [trustedAdult({ reviewBy })] } });
    renderWithProviders(<TrustedAdultPanel />);
    await screen.findByText("Jane Doe");

    expect(screen.queryByRole("button", { name: "Resubmit (same info)" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit with new info" })).toBeInTheDocument();
  });

  it("offers the same-info resubmit inside the warning window", async () => {
    const reviewBy = new Date(Date.now() + 10 * 86400000).toISOString();
    mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [trustedAdult({ reviewBy })] } });
    renderWithProviders(<TrustedAdultPanel />);
    await screen.findByText("Jane Doe");

    expect(screen.getByRole("button", { name: "Resubmit (same info)" })).toBeInTheDocument();
  });

  it("loads and renders the list from the mine endpoint", async () => {
    mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [trustedAdult()] } });
    renderWithProviders(<TrustedAdultPanel />);

    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(await screen.findByText("Jane Doe")).toBeInTheDocument();
    expect(screen.getByText("Approved")).toBeInTheDocument();
    expect(screen.getByText("Phone: 555-010-0000")).toBeInTheDocument();
    expect(screen.queryByText("No trusted adults added yet.")).not.toBeInTheDocument();
  });

  it("shows the empty state when there are none", async () => {
    mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [] } });
    renderWithProviders(<TrustedAdultPanel />);

    expect(await screen.findByText("No trusted adults added yet.")).toBeInTheDocument();
  });

  it("opens the add modal, blocks submit until the form is valid, then POSTs and reloads", async () => {
    const fetchSpy = mockFetchJson({
      "/api/trusted-adults/mine": () => ({ trustedAdults: [] }),
      "/api/trusted-adults": { id: 2 },
    });
    renderWithProviders(<TrustedAdultPanel />);
    await screen.findByText("No trusted adults added yet.");

    fireEvent.click(screen.getByRole("button", { name: /Add a trusted adult/i }));
    const submitBtn = await screen.findByRole("button", { name: /Submit for board review/i });
    // Nothing filled in yet: submit is blocked (no POST fires).
    fireEvent.click(submitBtn);
    expect(fetchSpy).not.toHaveBeenCalledWith("/api/trusted-adults", expect.anything());

    fireEvent.change(screen.getByLabelText(/Trusted adult's name/i), { target: { value: "Uncle Bob" } });
    fireEvent.change(screen.getByLabelText(/Their phone/i), { target: { value: "555-222-3333" } });
    fireEvent.change(
      screen.getByLabelText(/For the board: your relationship to this adult/i),
      { target: { value: "May pick up on Fridays." } },
    );

    fireEvent.click(submitBtn);

    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/trusted-adults",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    // Submitting closes the modal and reloads the list.
    await waitFor(() => expect(screen.queryByRole("button", { name: /Submit for board review/i })).not.toBeInTheDocument());
  });

  it("shows a bad phone and a bad email on their boxes at once, and sends nothing until they are fixed", async () => {
    const fetchSpy = mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [] }, "/api/trusted-adults": { id: 2 } });
    renderWithProviders(<TrustedAdultPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /Add a trusted adult/i }));
    fireEvent.change(await screen.findByLabelText(/Trusted adult's name/i), { target: { value: "Uncle Bob" } });
    fireEvent.change(screen.getByLabelText(/For the board: your relationship to this adult/i), { target: { value: "May pick up on Fridays." } });
    // Ten digits, but no US area code starts with 1.
    fireEvent.change(screen.getByLabelText(/Their phone/i), { target: { value: "155-222-3333" } });
    fireEvent.change(screen.getByLabelText(/Their email/i), { target: { value: "bob@localhost" } });
    const submit = screen.getByRole("button", { name: /Submit for board review/i });
    fireEvent.click(submit);

    expect(await screen.findByText("That phone number doesn't look right.")).toBeInTheDocument();
    expect(screen.getByText("That email address doesn't look right.")).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalledWith("/api/trusted-adults", expect.anything());

    fireEvent.change(screen.getByLabelText(/Their phone/i), { target: { value: "555-222-3333" } });
    fireEvent.change(screen.getByLabelText(/Their email/i), { target: { value: "" } });
    fireEvent.click(submit);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith("/api/trusted-adults", expect.objectContaining({ method: "POST" })));
  });

  it("answers the board's request for more information and sends it back", async () => {
    const fetchSpy = mockFetchJson({
      "/api/trusted-adults/mine": { trustedAdults: [trustedAdult({ status: "PENDING_SUBJECT_ACTION" })] },
      "/api/trusted-adults/1/resubmit": { reviewId: 1 },
    });
    renderWithProviders(<TrustedAdultPanel />);
    await screen.findByText("Board needs more info — see email");

    fireEvent.click(screen.getByRole("button", { name: "Answer the board" }));
    expect(await screen.findByLabelText(/Trusted adult's name/i)).toHaveValue("Jane Doe");
    fireEvent.change(screen.getByLabelText("Your reply to the board"), { target: { value: "Fridays only." } });
    fireEvent.click(screen.getByRole("button", { name: "Send back to the Board" }));

    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/trusted-adults/1/resubmit",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            trustedAdultName: "Jane Doe",
            trustedAdultPhone: "555-010-0000",
            trustedAdultEmail: "",
            familyContext: "Aunt, may pick up the kids.",
            answer: true,
            reply: "Fridays only.",
          }),
        }),
      ),
    );
  });

  it("withdraws an approved entry via the action endpoint", async () => {
    const fetchSpy = mockFetchJson({
      "/api/trusted-adults/mine": { trustedAdults: [trustedAdult()] },
      "/api/trusted-adults/1/withdraw": {},
    });
    renderWithProviders(<TrustedAdultPanel />);

    const card = (await screen.findByText("Jane Doe")).closest(".mantine-Card-root") as HTMLElement;
    await withdraw(card);

    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/trusted-adults/1/withdraw",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it.each([
    ["an approval in force", "APPROVED", "This ends Jane Doe's approval at once."],
    ["only a pending request", "PENDING_BOARD_REVIEW", "This withdraws your request for Jane Doe before the Board decides."],
  ])("asks before withdrawing %s, and sends nothing until confirmed", async (_case, status, loss) => {
    const fetchSpy = mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [trustedAdult({ status })] } });
    renderWithProviders(<TrustedAdultPanel />);

    const card = (await screen.findByText("Jane Doe")).closest(".mantine-Card-root") as HTMLElement;
    const dialog = await askToWithdraw(card);
    expect(dialog).toHaveTextContent(loss);
    expect(dialog).toHaveTextContent("your family would have to go back to the Board");
    expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
  });

  it("asks before cancelling a change request, says the approval stays, and cancels only once confirmed", async () => {
    const approved = trustedAdult();
    const pending = { ...approved.reviews[0], id: 2, kind: "RENEWAL", status: "PENDING_BOARD_REVIEW", effectiveFrom: null, reviewBy: null, proposedName: "Jane Roe" };
    const fetchSpy = mockFetchJson({
      "/api/trusted-adults/mine": { trustedAdults: [{ ...approved, reviews: [pending, ...approved.reviews] }] },
      "/api/trusted-adults/1/withdraw": { ok: true },
    });
    const posts = () => fetchSpy.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [url, init?.body]);
    renderWithProviders(<TrustedAdultPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel change request" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel this change request?" });
    expect(dialog).toHaveTextContent("your pending request about Jane Doe");
    expect(dialog).toHaveTextContent("Their current approval stays as it is.");
    expect(posts()).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel change request" }));
    await waitFor(() => expect(posts()).toEqual([["/api/trusted-adults/1/withdraw", JSON.stringify({ scope: "change" })]]));
  });

  it("says a withdraw worked", async () => {
    mockFetchJson({
      "/api/trusted-adults/mine": { trustedAdults: [trustedAdult()] },
      "/api/trusted-adults/1/withdraw": {},
    });
    renderWithProviders(<TrustedAdultPanel />);

    const card = (await screen.findByText("Jane Doe")).closest(".mantine-Card-root") as HTMLElement;
    await withdraw(card);

    await waitFor(() => expect(shown()).toEqual([expect.objectContaining({ color: "green", message: "Trusted adult withdrawn." })]));
  });

  it("shows fixed text in the lower right when a withdraw never answers, instead of nothing", async () => {
    const list = mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [trustedAdult()] } });
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST" ? Promise.reject(new TypeError("fetch failed: ECONNRESET")) : list(input, init),
    ) as unknown as typeof fetch;
    renderWithProviders(<TrustedAdultPanel />);

    const card = (await screen.findByText("Jane Doe")).closest(".mantine-Card-root") as HTMLElement;
    await withdraw(card);

    await waitFor(() =>
      expect(shown()).toEqual([
        expect.objectContaining({ color: "red", message: "Couldn't reach the server. Check your connection and try again.", autoClose: false }),
      ]),
    );
  });

  it("keeps the add modal open and shows a refused submit in the lower right", async () => {
    const list = mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [] } });
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? Promise.resolve(new Response(JSON.stringify({ error: "This trusted adult is already on your list." }), { status: 409 }))
        : list(input, init),
    ) as unknown as typeof fetch;
    renderWithProviders(<TrustedAdultPanel />);
    await screen.findByText("No trusted adults added yet.");

    fireEvent.click(screen.getByRole("button", { name: /Add a trusted adult/i }));
    fireEvent.change(await screen.findByLabelText(/Trusted adult's name/i), { target: { value: "Uncle Bob" } });
    fireEvent.change(screen.getByLabelText(/Their phone/i), { target: { value: "555-222-3333" } });
    fireEvent.change(screen.getByLabelText(/For the board: your relationship to this adult/i), { target: { value: "May pick up on Fridays." } });
    fireEvent.click(screen.getByRole("button", { name: /Submit for board review/i }));

    await waitFor(() =>
      expect(shown()).toEqual([
        expect.objectContaining({ color: "red", message: "This trusted adult is already on your list.", autoClose: false }),
      ]),
    );
    expect(screen.getByRole("button", { name: /Submit for board review/i })).toBeInTheDocument();
  });

  it("shows the load failure with a retry, not an empty list, when the load fails", async () => {
    mockFetchJson({});
    renderWithProviders(<TrustedAdultPanel />);

    expect(await screen.findByText("Couldn't load your trusted adults")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();
    expect(screen.queryByText("No trusted adults added yet.")).not.toBeInTheDocument();
  });

  it("replaces the list with the load failure when a reload after a write fails", async () => {
    let listLoads = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return new Response("{}", { status: 200 });
      listLoads += 1;
      return listLoads === 1
        ? new Response(JSON.stringify({ trustedAdults: [trustedAdult()] }), { status: 200 })
        : new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    }) as unknown as typeof fetch;
    renderWithProviders(<TrustedAdultPanel />);

    const card = (await screen.findByText("Jane Doe")).closest(".mantine-Card-root") as HTMLElement;
    await withdraw(card);

    expect(await screen.findByText("Couldn't load your trusted adults")).toBeInTheDocument();
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
  });

  it("offers Delete (not Withdraw) once an entry is withdrawn", async () => {
    mockFetchJson({ "/api/trusted-adults/mine": { trustedAdults: [trustedAdult({ status: "REVOKED" })] } });
    renderWithProviders(<TrustedAdultPanel />);

    const card = (await screen.findByText("Jane Doe")).closest(".mantine-Card-root") as HTMLElement;
    expect(within(card).getByRole("button", { name: /Delete/i })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /Withdraw/i })).not.toBeInTheDocument();
  });
});
