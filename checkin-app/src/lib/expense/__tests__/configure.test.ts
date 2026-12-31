import type { ExpensePosting, OutcomeMail, Outbound, PeopleDirectory, QbReader, QbRefs, QbVendors, SignoffDirectory } from "@checkin/expense";

const personRoleFindMany = jest.fn();
const budgetOwnerFindUnique = jest.fn();
const budgetOwnerFindMany = jest.fn();
const personFindUnique = jest.fn();
const personMergeFindUnique = jest.fn();
const personFindFirst = jest.fn();
const personFindMany = jest.fn();
const personMergeFindMany = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    personRole: { findMany: personRoleFindMany },
    budgetOwner: { findUnique: budgetOwnerFindUnique, findMany: budgetOwnerFindMany },
    person: { findUnique: personFindUnique, findFirst: personFindFirst, findMany: personFindMany },
    personMerge: { findUnique: personMergeFindUnique, findMany: personMergeFindMany },
  },
}));

// The library's root entry pulls in its generated Prisma client, which the jest env does not build.
const configureExpense = jest.fn<void, [{ signoff: SignoffDirectory; people: PeopleDirectory; quickbooks: { reader: QbReader; refs: QbRefs; vendors: QbVendors; posting: () => Promise<ExpensePosting | null> }; outbound: Outbound; outcomeMail: OutcomeMail }]>();
const reimburseeVendorId = jest.fn();
class QuickBooksNotConnectedError extends Error {}
jest.mock("@checkin/expense", () => ({ configureExpense, reimburseeVendorId, QuickBooksNotConnectedError }));
const createVendor = jest.fn();
jest.mock("@checkin/quickbooks", () => ({ createVendor }));
const { qbKey } = jest.requireActual<typeof import("@checkin/quickbooks")>("@checkin/quickbooks");
jest.mock("@/lib/components/host", () => ({ getOrg: jest.fn() }));
const getQuickBooks = jest.fn();
jest.mock("@/lib/quickbooks/client", () => ({ getQuickBooks }));
const booksMapAccounts = jest.fn();
jest.mock("@/lib/finance/booksMap", () => ({ booksMap: { accounts: booksMapAccounts } }));
const postToList = jest.fn().mockResolvedValue(undefined);
jest.mock("@/lib/emailOutbox", () => ({ postToList }));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), resolveDisplayTimezone: async () => "America/Chicago" }));
const postPurchaseOutcome = jest.fn();
jest.mock("@/lib/purchaseOutcomeMail", () => ({ postPurchaseOutcome }));

const NOT_DENIED = { household: { archivedAt: null }, NOT: { household: { orgMembership: { status: "DENIED" } } } };

async function signoff(): Promise<SignoffDirectory> {
  await jest.isolateModulesAsync(async () => {
    (await import("../configure")).configureRuntime();
  });
  return configureExpense.mock.calls.at(-1)![0].signoff;
}

beforeEach(() => jest.clearAllMocks());

it("binds the library's outbound port to checkin's gateway", async () => {
  let gateway: unknown;
  await jest.isolateModulesAsync(async () => {
    gateway = (await import("@/security/outbound")).outboundCall;
    (await import("../configure")).configureRuntime();
  });
  expect(configureExpense.mock.calls.at(-1)![0].outbound).toBe(gateway);
});

it("hands each outcome email copy, with its key, to the host's purchase outcome mail and passes on a failed hand-over", async () => {
  await jest.isolateModulesAsync(async () => {
    (await import("../configure")).configureRuntime();
  });
  const mail = configureExpense.mock.calls.at(-1)![0].outcomeMail;
  const notice = { receiptId: "r-1", outcome: "reimbursement_complete" as const, uploaderPersonId: 7, reimburseePersonId: 8, retailer: "Acme", receiptDate: "2026-10-02" };
  postPurchaseOutcome.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("db down"));
  await expect(mail.post(notice, "uploader", "k-u")).resolves.toBeUndefined();
  await expect(mail.post(notice, "reimbursee", "k-r")).rejects.toThrow("db down");
  expect(postPurchaseOutcome.mock.calls).toEqual([[notice, "uploader", "k-u"], [notice, "reimbursee", "k-r"]]);
});

describe("expense signer directory excludes people in a DENIED household", () => {
  it("FINANCE and BOARD holders", async () => {
    personRoleFindMany.mockResolvedValue([{ personId: 4 }]);
    const dir = await signoff();

    await expect(dir.financeHolders()).resolves.toEqual([4]);
    await dir.boardMembers();

    for (const [{ where }] of personRoleFindMany.mock.calls) {
      expect(where.person).toEqual(NOT_DENIED);
    }
  });

  it("a bucket's owner and treasurers", async () => {
    budgetOwnerFindUnique.mockResolvedValue({
      isOrgLevel: false,
      owner: { id: 7, household: { orgMembership: { status: "DENIED" } } },
      treasurers: [{ personId: 8 }],
    });
    const dir = await signoff();

    await expect(dir.bucketApprovers(100)).resolves.toEqual({ orgLevel: false, approvers: [8], owner: 7 });
    expect(budgetOwnerFindUnique.mock.calls[0][0].select.treasurers.where.person).toEqual(NOT_DENIED);
  });

  it("an org-level bucket has no approvers and no owner", async () => {
    budgetOwnerFindUnique.mockResolvedValue({ isOrgLevel: true, owner: { id: 7, household: null }, treasurers: [{ personId: 8 }] });
    await expect((await signoff()).bucketApprovers(100)).resolves.toEqual({ orgLevel: true, approvers: [], owner: null });
  });

  it("the non-org-level buckets a person owns or treasures, archived ones included", async () => {
    budgetOwnerFindMany.mockResolvedValue([]);
    const dir = await signoff();

    await dir.bucketsApprovedBy(7);

    const { where } = budgetOwnerFindMany.mock.calls[0][0];
    expect(where).toMatchObject({ isOrgLevel: false });
    expect(where).not.toHaveProperty("archivedAt");
    const [owner, treasurer] = where.OR;
    expect(owner).toEqual({ ownerId: 7, owner: NOT_DENIED });
    expect(treasurer.treasurers.some).toEqual({ personId: 7, person: NOT_DENIED });
  });
});

describe("a bucket's approvers are the ones the Board stored on it", () => {
  it("reads the bucket's own owner and treasurers, never a program's leaders", async () => {
    budgetOwnerFindUnique.mockResolvedValue({
      isOrgLevel: false,
      owner: { id: 7, household: { orgMembership: { status: "ACTIVE" } } },
      treasurers: [{ personId: 8 }],
    });

    await expect((await signoff()).bucketApprovers(100)).resolves.toEqual({ orgLevel: false, approvers: [7, 8], owner: 7 });
    const { where, select } = budgetOwnerFindUnique.mock.calls[0][0];
    expect(where).toEqual({ id: 100 });
    expect(Object.keys(select).sort()).toEqual(["isOrgLevel", "owner", "treasurers"]);
  });

  it("finds a person's buckets by owner or treasurer alone", async () => {
    budgetOwnerFindMany.mockResolvedValue([{ id: 100 }]);

    await expect((await signoff()).bucketsApprovedBy(7)).resolves.toEqual([100]);
    const { OR } = budgetOwnerFindMany.mock.calls[0][0].where;
    expect(OR.map((leg: Record<string, unknown>) => Object.keys(leg))).toEqual([["ownerId", "owner"], ["treasurers"]]);
  });
});

describe("the live person an id resolves to", () => {
  const people: Record<number, { id: number }> = { 2: { id: 2 } };
  const archive: Record<number, { toId: number }> = { 1: { toId: 2 }, 3: { toId: 2 }, 5: { toId: 6 } };
  beforeEach(() => {
    personFindUnique.mockImplementation(async ({ where }: { where: { id: number } }) => people[where.id] ?? null);
    personMergeFindUnique.mockImplementation(async ({ where }: { where: { fromId: number } }) => archive[where.fromId] ?? null);
    personFindMany.mockImplementation(async ({ where }: { where: { id: { in: number[] } } }) => where.id.in.filter((id) => id in people).map((id) => ({ id })));
  });

  it("is the person when live, the survivor through the merge archive, else null", async () => {
    const live = await (await signoff()).liveIds([2, 1, 3, 4]);
    expect([...live]).toEqual([[2, 2], [1, 2], [3, 2], [4, null]]);
  });

  it("is nobody when the archived survivor is gone", async () => {
    expect((await (await signoff()).liveIds([5])).get(5)).toBeNull();
  });

  it("every id stored for a live person is their own and each merged into them", async () => {
    personMergeFindMany.mockResolvedValue([{ fromId: 1 }, { fromId: 3 }]);
    await expect((await signoff()).storedIdsOf(2)).resolves.toEqual([2, 1, 3]);
    expect(personMergeFindMany.mock.calls[0][0].where).toEqual({ toId: 2 });
  });
});

describe("whether a reimbursee is an adult", () => {
  it.each([
    ["an adult by date of birth", { dateOfBirth: new Date("1980-01-01"), isDeclaredAdult: false }, true],
    ["a declared adult with no date of birth", { dateOfBirth: null, isDeclaredAdult: true }, true],
    ["a minor", { dateOfBirth: new Date(), isDeclaredAdult: false }, false],
    ["someone of unknown age", { dateOfBirth: null, isDeclaredAdult: false }, false],
    ["nobody live", null, false],
  ])("answers for %s", async (_label, row, adult) => {
    personFindFirst.mockResolvedValue(row);
    await expect((await signoff()).isAdult(7)).resolves.toBe(adult);
    expect(personFindFirst.mock.calls[0][0]).toMatchObject({ where: { id: 7 } });
  });
});

describe("expense QuickBooks reader", () => {
  async function reader(): Promise<QbReader> {
    await jest.isolateModulesAsync(async () => {
      (await import("../configure")).configureRuntime();
    });
    return configureExpense.mock.calls.at(-1)![0].quickbooks.reader;
  }

  it("throws 'not connected', never an empty read, while QuickBooks is off", async () => {
    getQuickBooks.mockResolvedValue(null);
    const qb = await reader();
    const reads = [
      qb.purchasesBetween("2026-01-01", "2026-01-31"),
      qb.billsBetween("2026-01-01", "2026-01-31"),
      qb.billPaymentsBetween("2026-01-01", "2026-01-31"),
      qb.purchasesByIds(["1"]),
      qb.billsByIds(["2"]),
      qb.billPaymentsByIds(["3"]),
    ];
    for (const read of reads) await expect(read).rejects.toBeInstanceOf(QuickBooksNotConnectedError);
  });

  it("maps by-id rows: a Bill's balance and linked BillPayments", async () => {
    getQuickBooks.mockResolvedValue({
      purchasesByIds: async () => [{ Id: "1", TxnDate: "2026-01-02", TotalAmt: 1 }],
      billsByIds: async () => [
        { Id: "2", TxnDate: "2026-01-03", TotalAmt: 5, Balance: 0, LinkedTxn: [{ TxnId: "3", TxnType: "BillPayment" }, { TxnId: "3", TxnType: "BillPayment" }, { TxnId: "9", TxnType: "PurchaseOrder" }] },
        { Id: "4", TxnDate: "2026-01-03", TotalAmt: 5 },
      ],
      billPaymentsByIds: async () => [{ Id: "3", TxnDate: "2026-01-04", TotalAmt: 5 }],
    });
    const qb = await reader();
    await expect(qb.purchasesByIds(["1"])).resolves.toEqual([{ id: "1", txnDate: "2026-01-02", totalCents: 100, accountRef: null, vendorRef: null }]);
    await expect(qb.billsByIds(["2", "4"])).resolves.toEqual([
      { id: "2", txnDate: "2026-01-03", balance: 0, paymentIds: ["3"] },
      { id: "4", txnDate: "2026-01-03", balance: null, paymentIds: [] },
    ]);
    await expect(qb.billPaymentsByIds(["3"])).resolves.toEqual([{ id: "3", txnDate: "2026-01-04" }]);
  });

  it("maps QuickBooks rows to cents and refs", async () => {
    getQuickBooks.mockResolvedValue({
      purchasesBetween: async () => [{ Id: "1", TxnDate: "2026-01-02", TotalAmt: 12.34, AccountRef: { value: "35" }, EntityRef: { value: "9" } }],
      billsBetween: async () => [{ Id: "2", TxnDate: "2026-01-03", TotalAmt: 5, VendorRef: { value: "8" } }],
      billPaymentsBetween: async () => [
        { Id: "3", TxnDate: "2026-01-04", TotalAmt: 5, Line: [{ LinkedTxn: [{ TxnId: "2", TxnType: "Bill" }, { TxnId: "2", TxnType: "Bill" }, { TxnId: "7", TxnType: "VendorCredit" }] }] },
      ],
    });
    const qb = await reader();
    await expect(qb.purchasesBetween("2026-01-01", "2026-01-31")).resolves.toEqual([
      { id: "1", txnDate: "2026-01-02", totalCents: 1234, accountRef: "35", vendorRef: "9" },
    ]);
    await expect(qb.billsBetween("2026-01-01", "2026-01-31")).resolves.toEqual([
      { id: "2", txnDate: "2026-01-03", totalCents: 500, accountRef: null, vendorRef: "8" },
    ]);
    await expect(qb.billPaymentsBetween("2026-01-01", "2026-01-31")).resolves.toEqual([{ id: "3", txnDate: "2026-01-04", billIds: ["2"] }]);
  });
});

describe("expense reimbursee Vendor ports", () => {
  async function ports() {
    await jest.isolateModulesAsync(async () => {
      (await import("../configure")).configureRuntime();
    });
    return configureExpense.mock.calls.at(-1)![0];
  }

  it("opens no Vendor client while QuickBooks is off", async () => {
    getQuickBooks.mockResolvedValue(null);
    await expect((await ports()).quickbooks.vendors.open()).resolves.toBeNull();
  });

  it("searches, reads by id and finds or creates through the guarded client", async () => {
    const qb = {
      vendorsMatching: jest.fn(async () => [{ Id: "3", DisplayName: "Pat Lee" }]),
      vendorById: jest.fn(async (id: string) => (id === "3" ? { Id: "3", DisplayName: "Pat Lee" } : null)),
    };
    getQuickBooks.mockResolvedValue(qb);
    createVendor.mockResolvedValue({ kind: "found", via: "name", id: "61", displayName: "Pat Lee (Vendor)" });
    const vendors = (await (await ports()).quickbooks.vendors.open())!;

    await expect(vendors.search("Pat")).resolves.toEqual([{ id: "3", displayName: "Pat Lee" }]);
    await expect(vendors.byId("3")).resolves.toEqual({ id: "3", displayName: "Pat Lee" });
    await expect(vendors.byId("4")).resolves.toBeNull();
    await expect(vendors.findOrCreate("Pat Lee", qbKey("k", "1"))).resolves.toEqual({ id: "61", displayName: "Pat Lee (Vendor)", created: false });
    expect(createVendor).toHaveBeenCalledWith(qb, "Pat Lee", "k:1");
  });

  it("matches a Bill against the reimbursee's linked Vendor", async () => {
    expect((await ports()).quickbooks.refs.vendorIdFor).toBe(reimburseeVendorId);
  });

  it("names a live person", async () => {
    personFindFirst.mockResolvedValue({ name: "Pat Lee" });
    await expect((await ports()).people.nameOf(9)).resolves.toBe("Pat Lee");
    expect(personFindFirst.mock.calls[0][0].where).toEqual({ id: 9 });
  });
});

describe("expense posting binding", () => {
  async function ports() {
    await jest.isolateModulesAsync(async () => {
      (await import("../configure")).configureRuntime();
    });
    return configureExpense.mock.calls.at(-1)![0].quickbooks;
  }

  /** QuickBooks holding account 41 of the given type; with no type, it holds no such account. */
  function clientWith(env: string, accountType: string | undefined) {
    const account = accountType && { Id: "41", Name: "Card", FullyQualifiedName: "Card", AccountType: accountType };
    return { env, accounts: jest.fn(), accountById: jest.fn(async (id: string) => (account && id === account.Id ? account : null)) };
  }

  beforeEach(() => booksMapAccounts.mockResolvedValue({ EXPENSE_PAYMENT: "41" }));

  it.each([
    ["Credit Card", "CreditCard"],
    ["Bank", "Cash"],
  ])("binds the guarded client and the books map's account; a %s account pays by %s", async (accountType, paymentType) => {
    const client = clientWith("sandbox", accountType);
    getQuickBooks.mockResolvedValue(client);
    await expect((await ports()).posting()).resolves.toEqual({ client, paymentAccountId: "41", paymentType, tipAccountId: null, feeAccountId: null, prod: false, sweepIncomplete: expect.any(Function) });
  });

  it("binds the books map's fees account beside the payment account", async () => {
    booksMapAccounts.mockResolvedValue({ EXPENSE_PAYMENT: "41", EXPENSE_FEES: "89" });
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Credit Card"));
    await expect((await ports()).posting()).resolves.toMatchObject({ paymentAccountId: "41", feeAccountId: "89" });
  });

  it("takes prod from the client's own environment, not a separate flag", async () => {
    getQuickBooks.mockResolvedValue(clientWith("production", "Bank"));
    await expect((await ports()).posting()).resolves.toMatchObject({ prod: true });
  });

  it("checks the account's type for each expense with one single-account read, never the whole list", async () => {
    const client = clientWith("sandbox", "Bank");
    getQuickBooks.mockResolvedValue(client);
    const { posting } = await ports();
    for (let i = 0; i < 3; i++) await expect(posting()).resolves.not.toBeNull();
    expect(client.accountById.mock.calls).toEqual([["41"], ["41"], ["41"]]);
    expect(client.accounts).not.toHaveBeenCalled();
  });

  it("takes a changed payment account, and its type, on the next read", async () => {
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Bank"));
    const { posting } = await ports();
    await expect(posting()).resolves.toMatchObject({ paymentAccountId: "41" });
    booksMapAccounts.mockResolvedValue({ EXPENSE_PAYMENT: "42" });
    await expect(posting()).resolves.toBeNull();
  });

  it("is unbound while the books map has no payment account", async () => {
    booksMapAccounts.mockResolvedValue({});
    await expect((await ports()).posting()).resolves.toBeNull();
    expect(getQuickBooks).not.toHaveBeenCalled();
  });

  it("is unbound while QuickBooks is off", async () => {
    getQuickBooks.mockResolvedValue(null);
    await expect((await ports()).posting()).resolves.toBeNull();
  });

  it.each([
    ["an Expense account", "Expense"],
    ["an account QuickBooks no longer has", undefined],
  ])("is unbound for %s and emails finance under a key a restart repeats", async (_label, accountType) => {
    getQuickBooks.mockResolvedValue(clientWith("sandbox", accountType));
    await expect((await ports()).posting()).resolves.toBeNull();
    await expect((await ports()).posting()).resolves.toBeNull();
    const [first, second] = postToList.mock.calls;
    expect(first.slice(0, 2)).toEqual(["finance", "finance.expensePaymentAccount"]);
    expect(first[3]).toEqual(expect.stringContaining(":41:"));
    expect(second[3]).toBe(first[3]);
  });

  it("writes the refused-account alert again after a write that failed", async () => {
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Expense"));
    const { posting } = await ports();
    postToList.mockRejectedValueOnce(new Error("db down"));
    const quiet = jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(posting()).resolves.toBeNull();
    await expect(posting()).resolves.toBeNull();
    expect(postToList).toHaveBeenCalledTimes(2);
    quiet.mockRestore();
  });

  it("names what posting lacks for the status page, without emailing finance", async () => {
    const { expensePostingMissing } = await import("../configure");
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Bank"));
    await expect(expensePostingMissing()).resolves.toEqual([]);
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Expense"));
    await expect(expensePostingMissing()).resolves.toEqual(["a Bank or Credit Card account for Organisation card (the one picked is a Expense account)"]);
    getQuickBooks.mockResolvedValue(null);
    await expect(expensePostingMissing()).resolves.toEqual(["a QuickBooks connection"]);
    booksMapAccounts.mockResolvedValue({});
    await expect(expensePostingMissing()).resolves.toEqual(["no account picked for: Organisation card"]);
    expect(postToList).not.toHaveBeenCalled();
  });

  it("emails finance when the daily sweep reads a full page", async () => {
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Bank"));
    const bound = await (await ports()).posting();
    await bound!.sweepIncomplete({ orgId: "org", since: new Date("2026-10-01T08:00:00Z") });
    expect(postToList).toHaveBeenCalledTimes(1);
    expect(postToList.mock.calls[0].slice(0, 2)).toEqual(["finance", "finance.expenseSweepIncomplete"]);
    expect(postToList.mock.calls[0][2].since).toBe("2026-10-01");
  });

  it("dates the sweep email by the organization's day when UTC is already on the next one", async () => {
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Bank"));
    const bound = await (await ports()).posting();
    await bound!.sweepIncomplete({ orgId: "org", since: new Date("2026-12-23T01:30:00Z") });
    expect(postToList.mock.calls[0][2].since).toBe("2026-12-22");
  });

  it("throws when the sweep alert could not be written, so the sweep logs it", async () => {
    getQuickBooks.mockResolvedValue(clientWith("sandbox", "Bank"));
    const bound = await (await ports()).posting();
    postToList.mockRejectedValueOnce(new Error("db down"));
    await expect(bound!.sweepIncomplete({ orgId: "org", since: new Date("2026-10-01T08:00:00Z") })).rejects.toThrow("db down");
  });

  it("matches Purchases against the same books-map account", async () => {
    await expect((await ports()).refs.paymentAccountId()).resolves.toBe("41");
    booksMapAccounts.mockResolvedValue({});
    await expect((await ports()).refs.paymentAccountId()).resolves.toBeNull();
  });
});
