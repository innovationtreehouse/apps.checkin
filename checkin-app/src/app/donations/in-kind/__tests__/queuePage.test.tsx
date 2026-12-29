import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { HttpError } from "@checkin/component-ui";
import { QUICKBOOKS_UNSURE } from "@checkin/quickbooks/accountTypes";
import InKindQueuePage from "@checkin/bulk-donation/pages/inKindQueue";

const mockReload = jest.fn();
const mockApi = jest.fn<Promise<unknown>, unknown[]>();
let mockUser: Record<string, unknown> = { id: 1, isFinance: true };
let mockQueue: unknown[] = [];
let mockLive: unknown[] = [];

jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: mockUser } }) }));
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));
jest.mock("@checkin/bulk-donation/components/api", () => ({
  ...jest.requireActual("@checkin/bulk-donation/components/api"),
  useLoad: (path: string) => ({ data: path === "/in-kind/queue" ? mockQueue : path === "/api/books-map/quickbooks-accounts" ? mockLive : [], error: null, reload: mockReload }),
  api: (...args: unknown[]) => mockApi(...args),
}));

const unbooked = {
  id: 4,
  source: "manual",
  receiptId: null,
  receiptDate: null,
  donationDate: "2026-10-02",
  moneyReceivedAt: "2026-10-02T12:00:00.000Z",
  budgetOwnerId: 1,
  budgetOwnerName: "Robotics",
  totalValueCents: 3500,
  outcome: "ACCEPTED",
  state: "booking",
  waitingOn: ["booking"],
  revenueBooking: null,
  expenseBooking: null,
  qbState: "UNBOOKED",
  qbNote: "Dated in closed books: the app will not book it; finance skips it",
  warnDonorSurnameMatch: false,
  warnDonorIsRecorder: false,
  warnLargeValue: false,
  warnDonorReplaced: false,
  callerConflicted: false,
  allFinanceConflicted: false,
  lines: [],
};

const wrap = () => render(<MantineProvider><InKindQueuePage /></MantineProvider>);
const lastBody = () => JSON.parse(String((mockApi.mock.calls.at(-1)?.[1] as RequestInit).body));

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ||= () => {};
});

beforeEach(() => {
  mockApi.mockReset();
  mockApi.mockResolvedValue({});
  mockUser = { id: 1, isFinance: true };
  mockQueue = [unbooked];
  mockLive = [];
});

describe("in-kind queue: the accept screen", () => {
  const HOUSEHOLD = "I am not the donor and do not share a household with them.";
  const GOODS = /I have confirmed these goods exist and arrived/;
  const undecided = { ...unbooked, source: "receipt", receiptId: "r-1", outcome: null, state: "decision", waitingOn: ["decision"], qbState: null, qbNote: null };

  it("enables accept only once the goods are confirmed, and sends the confirmation", async () => {
    mockQueue = [undecided];
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "Decide" }));
    fireEvent.click(screen.getByLabelText(HOUSEHOLD));
    const accept = screen.getByRole("button", { name: "Accept" });
    expect(accept).toBeDisabled();
    fireEvent.click(screen.getByLabelText(GOODS));
    fireEvent.click(accept);
    await waitFor(() => expect(lastBody()).toEqual({ outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true }));
  });

  it("refuses without confirming the goods", async () => {
    mockQueue = [undecided];
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "Decide" }));
    fireEvent.click(screen.getByLabelText(HOUSEHOLD));
    fireEvent.click(screen.getByRole("button", { name: "Refuse" }));
    await waitFor(() => expect(lastBody()).toEqual({ outcome: "refuse", confirmOutsideDonorHousehold: true }));
  });

  it("does not ask about the goods when changing an accepted gift's bucket", async () => {
    mockQueue = [{ ...undecided, outcome: "ACCEPTED", state: "booking", waitingOn: ["booking"] }];
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "Change bucket" }));
    expect(screen.queryByLabelText(GOODS)).toBeNull();
    fireEvent.click(screen.getByLabelText(HOUSEHOLD));
    fireEvent.click(screen.getAllByRole("button", { name: "Change bucket" })[1]);
    await waitFor(() => expect(lastBody()).toEqual({ outcome: "accept", bucketId: 1, confirmOutsideDonorHousehold: true }));
  });
});

describe("in-kind queue: finance's QuickBooks actions", () => {
  it("books, skips with a reason, and matches by id", async () => {
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "QuickBooks" }));
    expect(screen.getByText(/Dated in closed books/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Book" }));
    await waitFor(() => expect(mockApi).toHaveBeenCalledWith("/in-kind/manual/4/qb-resolve", expect.objectContaining({ method: "POST" })));
    expect(lastBody()).toEqual({ action: "book" });

    fireEvent.click(screen.getByRole("button", { name: "QuickBooks" }));
    const skip = screen.getByRole("button", { name: "Skip" });
    expect(skip).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Booked by hand in 2025" } });
    expect(skip).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Booked by hand in QuickBooks"));
    fireEvent.click(skip);
    await waitFor(() => expect(lastBody()).toEqual({ action: "skip", basis: "booked_by_hand", reason: "Booked by hand in 2025" }));

    fireEvent.click(screen.getByRole("button", { name: "QuickBooks" }));
    fireEvent.change(screen.getByLabelText("Deposit id"), { target: { value: "51" } });
    fireEvent.change(screen.getByLabelText("Purchase id"), { target: { value: "52" } });
    fireEvent.click(screen.getByRole("button", { name: "Match pair" }));
    await waitFor(() => expect(lastBody()).toEqual({ action: "match", depositId: "51", purchaseId: "52" }));
  });

  it("offers to skip anyway only once the app can't tell whether it booked the gift, and sends the confirmation", async () => {
    const CHECKED = "I checked QuickBooks; skip anyway";
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "QuickBooks" }));
    fireEvent.click(screen.getByLabelText("Shouldn't be booked"));
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Given back" } });
    const skip = screen.getByRole("button", { name: "Skip" });

    mockApi.mockRejectedValueOnce(new HttpError("Already resolved", 409));
    fireEvent.click(skip);
    await waitFor(() => expect(mockApi).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(skip).toBeEnabled());
    expect(screen.queryByLabelText(CHECKED)).toBeNull();

    mockApi.mockRejectedValueOnce(new HttpError("QuickBooks is not connected", 503, [], QUICKBOOKS_UNSURE));
    fireEvent.click(skip);
    fireEvent.click(await screen.findByLabelText(CHECKED));
    await waitFor(() => expect(skip).toBeEnabled());
    fireEvent.click(skip);
    await waitFor(() => expect(lastBody()).toEqual({ action: "skip", basis: "not_to_book", reason: "Given back", checkedQuickBooks: true }));
  });

  it("offers the actions only to finance, and only on a gift the drain handed over", () => {
    mockQueue = [unbooked, { ...unbooked, id: 5, qbState: null, qbNote: null }];
    wrap();
    expect(screen.getAllByRole("button", { name: "QuickBooks" })).toHaveLength(1);
  });

  it("shows a gift that stays only for its QuickBooks note, and clears the note with how it was answered", async () => {
    const qbNote = "QuickBooks JournalEntry 9100 carries this gift's key but is not linked to it; void it or link it";
    mockQueue = [{ ...unbooked, state: null, waitingOn: [], qbState: "DISMISSED", qbNote }];
    wrap();
    expect(screen.getByText("QuickBooks note")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "QuickBooks" }));
    expect(screen.queryByRole("button", { name: "Book" })).toBeNull();
    fireEvent.change(screen.getByLabelText("How it was answered"), { target: { value: "Voided 9100" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear note" }));
    await waitFor(() => expect(lastBody()).toEqual({ action: "clear", reason: "Voided 9100" }));
  });

  it("offers a gift changed in QuickBooks match and skip, never book, even with its note cleared", async () => {
    mockQueue = [{ ...unbooked, state: "booking", waitingOn: ["booking"], qbState: "DRIFT", qbNote: null, revenueBooking: "DRIFT", expenseBooking: "DRIFT" }];
    wrap();
    expect(screen.getByText("Changed in QuickBooks")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "QuickBooks" }));
    expect(screen.queryByRole("button", { name: "Book" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Journal entry id"), { target: { value: "9100" } });
    fireEvent.click(screen.getByRole("button", { name: "Match" }));
    await waitFor(() => expect(lastBody()).toEqual({ action: "match", journalEntryId: "9100" }));
  });

  it("shows a board member no QuickBooks actions", () => {
    mockUser = { id: 1, isBoardMember: true };
    wrap();
    expect(screen.queryByRole("button", { name: "QuickBooks" })).toBeNull();
  });
});

describe("in-kind queue: what a skip or match saved", () => {
  const NOT_SKIPPED = "The app had already booked this gift; it is now linked to the app's own journal entry and was not skipped";
  const LINKED_OWN_ENTRY = "This gift is linked to the journal entry the app itself created";

  beforeEach(() => {
    jest.mocked(notifications.show).mockClear();
    mockReload.mockClear();
  });

  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const skip = () => {
    fireEvent.click(screen.getByLabelText("Booked by hand in QuickBooks"));
    type("Reason", "Entered on Monday");
    press("Skip");
  };
  const matchEntry = () => {
    type("Journal entry id", "9100");
    press("Match");
  };
  const matchPair = () => {
    type("Deposit id", "51");
    type("Purchase id", "52");
    press("Match pair");
  };

  it.each([
    ["skip", "DISMISSED", skip, { message: "Skipped", color: "green" }],
    ["match", "MATCHED", matchEntry, { message: "Matched", color: "green" }],
    ["pair match", "MATCHED", matchPair, { message: "Matched", color: "green" }],
    ["skip", "CREATED", skip, { message: NOT_SKIPPED, color: "yellow", autoClose: false }],
    ["match", "CREATED", matchEntry, { message: LINKED_OWN_ENTRY, color: "yellow", autoClose: false }],
    ["pair match", "CREATED", matchPair, { message: LINKED_OWN_ENTRY, color: "yellow", autoClose: false }],
  ])("a %s answering %s shows one message saying so, and reloads the queue", async (_name, qbState, act, shown) => {
    mockApi.mockResolvedValue({ ...unbooked, qbState });
    wrap();
    press("QuickBooks");
    act();
    await waitFor(() => expect(mockReload).toHaveBeenCalled());
    expect(notifications.show).toHaveBeenCalledTimes(1);
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining(shown));
  });
});

describe("in-kind queue: inactive QuickBooks accounts", () => {
  it("offers no inactive account, and warns beside a line set by hand to one", () => {
    mockLive = [
      { id: "600", name: "Supplies", accountType: "Expense", active: true },
      { id: "601", name: "Old supplies", accountType: "Expense", active: false },
    ];
    mockQueue = [{ ...unbooked, lines: [{ id: 9, gtin13: null, description: "Lumber", quantity: 1, valueCents: 3500, suggestedValueCents: null, quickBooksAccountId: "601" }] }];
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "QuickBooks" }));
    const warning = screen.getByText("Old supplies is inactive in QuickBooks. Pick an active one.").closest<HTMLElement>("[role=alert]")!;
    expect(within(warning).getByRole("button", { name: "Update now" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("textbox", { name: "Account" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Supplies (Expense)"]);
  });
});
