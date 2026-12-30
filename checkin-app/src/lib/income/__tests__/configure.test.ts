/**
 * @jest-environment node
 */
import type { IncomeConfig } from "@checkin/income";

// The library's root entry pulls in its generated Prisma client, which the jest env does not build.
const configureIncome = jest.fn<void, [IncomeConfig]>();
const roleAccounts = jest.fn();
jest.mock("@checkin/income", () => ({
  BANK_ROLE: { shopify: "SHOPIFY_BANK", benevity: "BENEVITY_BANK" },
  SHOPIFY_LINE_ROLES: { charge_remainder: "SHOPIFY_CHARGE_REMAINDER", fees: "SHOPIFY_FEES", adjustments: "SHOPIFY_ADJUSTMENTS" },
  roleAccounts,
  configureIncome,
  mirrorPayoutStatus: (s: string) => s.toLowerCase(),
  mirrorSource: (s: string) => (s === "UNKNOWN" ? null : "api"),
  toQbDeposit: (d: { Id: string }) => ({ id: d.Id }),
}));
jest.mock("@/lib/components/host", () => ({ getOrg: jest.fn(), getPrincipal: jest.fn() }));
const mirrorConfigured = jest.fn(() => false);
const incomeItemsSeen = jest.fn();
const mirrorRows = { paid: jest.fn(), one: jest.fn(), transactions: jest.fn() };
jest.mock("@/lib/shopifyRead/client", () => ({
  isConfigured: () => mirrorConfigured(),
  incomeItemsSeen: () => incomeItemsSeen(),
  incomePaidPayoutsSince: (from: Date) => mirrorRows.paid(from),
  incomePayout: (gid: string) => mirrorRows.one(gid),
  incomePayoutTransactions: (gid: string) => mirrorRows.transactions(gid),
}));
const withAppItems = jest.fn();
jest.mock("../appItems", () => ({ withAppItems: (sold: unknown) => withAppItems(sold) }));
const getQuickBooks = jest.fn();
const buildQuickBooks = jest.fn();
jest.mock("@/lib/quickbooks/client", () => ({
  getQuickBooks,
  buildQuickBooks,
  quickBooksMissing: jest.requireActual("@/lib/quickbooks/client").quickBooksMissing,
}));
const listQuickBooksAccounts = jest.fn();
jest.mock("@/lib/finance/quickBooksLists", () => ({ listQuickBooksAccounts: () => listQuickBooksAccounts() }));
const listQuickBooksClasses = jest.fn();
jest.mock("@/lib/finance/budgetOwners", () => ({ listQuickBooksClasses: () => listQuickBooksClasses() }));
const postToList = jest.fn().mockResolvedValue(undefined);
const emailListDecision = jest.fn().mockResolvedValue(undefined);
jest.mock("@/lib/emailOutbox", () => ({ postToList, emailListDecision }));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), resolveDisplayTimezone: async () => "America/Chicago" }));

async function config(): Promise<IncomeConfig> {
  await jest.isolateModulesAsync(async () => {
    (await import("../configure")).configureRuntime();
  });
  return configureIncome.mock.calls.at(-1)![0];
}

const REALM = "QuickBooks company (QBO_REALM_ID)";
const REFRESHER = "QuickBooks token refresher (QBO_REFRESHER_FN)";
const QBO_SET_UP = { CHECKIN_ENV: "prod", QBO_ENVIRONMENT: "production", QBO_DEV_CLIENT_ID: "dev-id", QBO_REALM_ID: "123", QBO_REFRESHER_FN: "qbo-refresher" };
/** Which of the two QuickBooks settings are left unset, and what the lane then names. */
const QBO_GAPS: [string, string[], string[]][] = [
  ["neither set", ["QBO_REALM_ID", "QBO_REFRESHER_FN"], [REALM, REFRESHER]],
  ["only the realm set", ["QBO_REFRESHER_FN"], [REFRESHER]],
  ["only the refresher set", ["QBO_REALM_ID"], [REALM]],
  ["both set", [], []],
];

const ENV = { ...process.env };
beforeEach(() => jest.clearAllMocks());
afterEach(() => {
  process.env = { ...ENV };
});

describe("income item list binding", () => {
  it("adds the app's items to the items sold", async () => {
    mirrorConfigured.mockReturnValue(true);
    const sold = [{ variantId: "1", title: "Sold", sku: null }];
    const merged = [...sold, { variantId: "2", title: "Unsold", sku: null }];
    incomeItemsSeen.mockResolvedValue(sold);
    withAppItems.mockResolvedValue(merged);
    await expect((await config()).mirror!.itemsSeen()).resolves.toEqual(merged);
    expect(withAppItems).toHaveBeenCalledWith(sold);
    mirrorConfigured.mockReturnValue(false);
  });
});

describe("income payout mirror binding", () => {
  beforeEach(() => mirrorConfigured.mockReturnValue(true));
  afterEach(() => mirrorConfigured.mockReturnValue(false));

  it("hands income only payouts and transactions whose source it recognizes, so no other row is booked", async () => {
    mirrorRows.paid.mockResolvedValue([{ payoutGid: "p-1", status: "PAID", source: "INCREMENTAL" }, { payoutGid: "p-2", status: "PAID", source: "UNKNOWN" }]);
    mirrorRows.one.mockResolvedValue({ payoutGid: "p-2", status: "PAID", source: "UNKNOWN" });
    mirrorRows.transactions.mockResolvedValue([{ txnGid: "t-1", source: "INCREMENTAL" }, { txnGid: "t-2", source: "UNKNOWN" }]);

    const mirror = (await config()).mirror!;

    await expect(mirror.paidPayoutsSince(new Date("2026-10-01"))).resolves.toEqual([{ payoutGid: "p-1", status: "paid", source: "api" }]);
    await expect(mirror.payout("p-2")).resolves.toBeNull();
    await expect(mirror.transactions("p-1")).resolves.toEqual([{ txnGid: "t-1", source: "api" }]);
  });

  it("answers null for a payout the mirror does not hold", async () => {
    mirrorRows.one.mockResolvedValue(null);
    await expect((await config()).mirror!.payout("p-9")).resolves.toBeNull();
  });
});

describe("income QuickBooks deposit binding", () => {
  beforeEach(() => {
    process.env.QBO_REALM_ID = "123";
  });

  it("throws while QuickBooks is off, never an empty read that looks like missing deposits", async () => {
    getQuickBooks.mockResolvedValue(null);
    await expect((await config()).deposits!.depositsBetween("2026-10-01", "2026-10-31")).rejects.toThrow("QuickBooks is off");
  });

  it("reads the asked-for dates through the guarded client", async () => {
    const depositsBetween = jest.fn().mockResolvedValue([{ Id: "77" }]);
    getQuickBooks.mockResolvedValue({ depositsBetween });
    await expect((await config()).deposits!.depositsBetween("2026-10-01", "2026-10-31")).resolves.toEqual([{ id: "77" }]);
    expect(depositsBetween).toHaveBeenCalledWith("2026-10-01", "2026-10-31");
  });
});

describe("income QuickBooks Class binding", () => {
  it("is unbound without a QuickBooks realm", async () => {
    delete process.env.QBO_REALM_ID;
    expect((await config()).classes).toBeUndefined();
  });

  it("answers only the active Classes", async () => {
    process.env.QBO_REALM_ID = "123";
    getQuickBooks.mockResolvedValue({
      classes: async () => [
        { Id: "1", Name: "Camp", FullyQualifiedName: "Camp", Active: true },
        { Id: "2", Name: "Old", FullyQualifiedName: "Old", Active: false },
        { Id: "3", Name: "Shop", FullyQualifiedName: "Shop" },
      ],
    });
    await expect((await config()).classes!.activeClassIds()).resolves.toEqual(["1", "3"]);
  });

  it("throws while QuickBooks is off", async () => {
    process.env.QBO_REALM_ID = "123";
    getQuickBooks.mockResolvedValue(null);
    await expect((await config()).classes!.activeClassIds()).rejects.toThrow("QuickBooks is off");
  });
});

describe("income saved Class list binding", () => {
  it("answers the active Classes in the app's copy without asking QuickBooks", async () => {
    delete process.env.QBO_REALM_ID;
    listQuickBooksClasses.mockResolvedValue([
      { id: "1", name: "Camp", active: true },
      { id: "2", name: "Old", active: false },
    ]);
    await expect((await config()).savedClasses!.activeClassIds()).resolves.toEqual(["1"]);
    expect(getQuickBooks).not.toHaveBeenCalled();
  });
});

describe("income posting binding", () => {
  const client = { bookCloseDate: jest.fn() };

  beforeEach(() => {
    Object.assign(process.env, QBO_SET_UP);
    delete process.env.INCOME_MIRROR_NEWEST_WINS;
    buildQuickBooks.mockReturnValue(client);
  });

  it("binds the guarded client, creation gated", async () => {
    expect((await config()).posting).toEqual({ client, mirrorNewestWins: false });
  });

  it("opens creation only when the mirror is newest-wins", async () => {
    process.env.INCOME_MIRROR_NEWEST_WINS = "true";
    expect((await config()).posting?.mirrorNewestWins).toBe(true);
  });

  it("is unbound without a QuickBooks realm", async () => {
    delete process.env.QBO_REALM_ID;
    expect((await config()).posting).toBeUndefined();
    expect(buildQuickBooks).not.toHaveBeenCalled();
  });

  it("is unbound when the guard refuses the company", async () => {
    buildQuickBooks.mockReturnValue(null);
    expect((await config()).posting).toBeUndefined();
  });

  it("names what posting still lacks, counting the Shopify roles as the drain resolves them", async () => {
    const { incomePostingMissing } = await import("../configure");
    roleAccounts.mockResolvedValue({ SHOPIFY_BANK: "1", SHOPIFY_FEES: "3" });
    await expect(incomePostingMissing()).resolves.toEqual([
      "Shopify mirror",
      "the switch INCOME_MIRROR_NEWEST_WINS=true",
      "no account picked for: Shopify: card remainder, Shopify: adjustments",
    ]);
    delete process.env.QBO_REALM_ID;
    roleAccounts.mockResolvedValue({ SHOPIFY_BANK: "1", SHOPIFY_CHARGE_REMAINDER: "3", SHOPIFY_FEES: "4", SHOPIFY_ADJUSTMENTS: "5" });
    await expect(incomePostingMissing()).resolves.toEqual([REALM, "Shopify mirror", "the switch INCOME_MIRROR_NEWEST_WINS=true"]);
  });

  it.each(QBO_GAPS)("names the QuickBooks settings Shopify income lacks: %s", async (_name, unset, missing) => {
    const { incomePostingMissing } = await import("../configure");
    unset.forEach((k) => delete process.env[k]);
    process.env.INCOME_MIRROR_NEWEST_WINS = "true";
    mirrorConfigured.mockReturnValueOnce(true);
    roleAccounts.mockResolvedValue({ SHOPIFY_BANK: "1", SHOPIFY_CHARGE_REMAINDER: "3", SHOPIFY_FEES: "4", SHOPIFY_ADJUSTMENTS: "5" });
    await expect(incomePostingMissing()).resolves.toEqual(missing);
    expect(getQuickBooks).not.toHaveBeenCalled();
  });
});

describe("Benevity posting readiness", () => {
  it("names every Benevity role the books map leaves unset; gifts and matches book to their rules' accounts, net of fees", async () => {
    const { benevityPostingMissing } = await import("../configure");
    Object.assign(process.env, QBO_SET_UP);
    roleAccounts.mockResolvedValue({});
    await expect(benevityPostingMissing()).resolves.toEqual(["no account picked for: Benevity disbursements: bank account"]);
  });

  it.each(QBO_GAPS)("names the QuickBooks settings it lacks: %s", async (_name, unset, missing) => {
    const { benevityPostingMissing } = await import("../configure");
    Object.assign(process.env, QBO_SET_UP);
    unset.forEach((k) => delete process.env[k]);
    roleAccounts.mockResolvedValue({ BENEVITY_BANK: "1" });
    await expect(benevityPostingMissing()).resolves.toEqual(missing);
    expect(getQuickBooks).not.toHaveBeenCalled();
  });
});

describe("income QuickBooks account list binding", () => {
  it("reads the books map's account list", async () => {
    const accounts = [{ id: "4001", name: "Sales", accountType: "Income", active: true }];
    listQuickBooksAccounts.mockResolvedValue(accounts);
    await expect((await config()).quickBooksAccounts!()).resolves.toEqual(accounts);
  });
});

describe("income alerts", () => {
  it("writes each alert to the finance list through the outbox", async () => {
    const { alerts } = await config();
    await alerts!.postCapReached({ orgId: "org", cap: "count", created: 5, createdCents: 500, remaining: 2 });
    await expect(alerts!.bucketUnusable({ orgId: "org", budgetOwnerId: 3, bucketName: null, issue: "archived", itemCount: 4 })).resolves.toBe(true);
    await alerts!.sweepIncomplete({ orgId: "org", since: new Date("2026-10-01T08:00:00Z") });
    expect(emailListDecision.mock.calls.map((c) => c.slice(0, 2))).toEqual([["finance", "finance.incomePostCap"], ["finance", "finance.incomeSweepIncomplete"]]);
    expect(emailListDecision.mock.calls[1][2].since).toBe("2026-10-01");
    expect(postToList.mock.calls[0].slice(0, 2)).toEqual(["finance", "finance.incomeBucketUnusable"]);
    expect(postToList.mock.calls[0][2]).toMatchObject({ bucketName: "#3", itemCount: "4" });
  });

  it("dates the sweep email by the organization's day when UTC is already on the next one", async () => {
    const { alerts } = await config();
    await alerts!.sweepIncomplete({ orgId: "org", since: new Date("2026-12-23T01:30:00Z") });
    expect(emailListDecision.mock.calls[0][2].since).toBe("2026-12-22");
  });

  it("rejects the bucket alert when it could not be written, so the next run alerts again", async () => {
    const { alerts } = await config();
    postToList.mockRejectedValueOnce(new Error("db down"));
    await expect(alerts!.bucketUnusable({ orgId: "org", budgetOwnerId: 3, bucketName: "Bikes", issue: "archived", itemCount: 1 })).rejects.toThrow("db down");
  });
});
