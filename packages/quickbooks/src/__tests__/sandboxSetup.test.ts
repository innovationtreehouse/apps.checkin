import { afterEach, describe, expect, it, vi } from "vitest";
import { QboRequestError, QuickBooksClient } from "../client";
import { faultTextOf } from "../faultText";
import { runSandboxSetup } from "../../scripts/sandboxSetupRun";
import { CREATE, CREATE_SANDBOX_LIST } from "../internal";
import {
  VENDORCHECK_CUSTOMER,
  VENDORCHECK_MIN_DEPOSITS,
  assertSandboxSetupTarget,
  ensureSandboxLists,
  ensureVendorcheckFixtures,
  type SandboxSetupClient,
} from "../sandboxSetup";
import type { QboAccount, QboClass } from "../types";
import { DEV_SEED_ACCOUNTS } from "../../../../checkin-app/src/lib/dev/linkNames";

function fakeClient(classes: QboClass[], accounts: QboAccount[]) {
  let next = 500;
  const create = vi.fn<(entity: "Class" | "Account", body: Record<string, unknown>) => Promise<{ Id: string }>>(async () => ({ Id: String(next++) }));
  const client = {
    classes: vi.fn(async () => classes),
    query: vi.fn(async () => accounts),
    [CREATE_SANDBOX_LIST]: create,
  } as unknown as SandboxSetupClient;
  return { client, create };
}

const lists = {
  classes: ["Sponsored Programs:Woodworking", "Sponsored Programs", "Shop"],
  accounts: [
    { name: "Office expenses:Merchant account fees", accountType: "Expense" },
    { name: "Office expenses", accountType: "Expense" },
    { name: "Checking", accountType: "Bank" },
  ],
};

describe("ensureSandboxLists", () => {
  it("creates every missing Class and account, parents first with a ParentRef", async () => {
    const { client, create } = fakeClient([], []);
    const report = await ensureSandboxLists(client, lists);

    expect(create.mock.calls).toEqual([
      ["Class", { Name: "Sponsored Programs" }],
      ["Class", { Name: "Shop" }],
      ["Class", { Name: "Woodworking", SubClass: true, ParentRef: { value: "500" } }],
      ["Account", { Name: "Office expenses", AccountType: "Expense" }],
      ["Account", { Name: "Checking", AccountType: "Bank" }],
      ["Account", { Name: "Merchant account fees", AccountType: "Expense", SubAccount: true, ParentRef: { value: "503" } }],
    ]);
    expect(report.created).toHaveLength(6);
    expect(report.problems).toEqual([]);
  });

  it("sends AccountSubType only for an entry that names one", async () => {
    const { client, create } = fakeClient([], []);
    await ensureSandboxLists(client, {
      classes: [],
      accounts: [
        { name: "Furniture & fixtures", accountType: "Fixed Asset", accountSubType: "FurnitureAndFixtures" },
        { name: "Checking", accountType: "Bank" },
      ],
    });

    expect(create.mock.calls).toEqual([
      ["Account", { Name: "Furniture & fixtures", AccountType: "Fixed Asset", AccountSubType: "FurnitureAndFixtures" }],
      ["Account", { Name: "Checking", AccountType: "Bank" }],
    ]);
  });

  it("counts an existing account of the listed type as present whatever its detail type", async () => {
    const { client, create } = fakeClient(
      [],
      [{ Id: "7", Name: "Improvements", FullyQualifiedName: "Improvements", AccountType: "Fixed Asset", Active: true }],
    );
    const report = await ensureSandboxLists(client, {
      classes: [],
      accounts: [{ name: "Improvements", accountType: "Fixed Asset", accountSubType: "LeaseholdImprovements" }],
    });

    expect(create).not.toHaveBeenCalled();
    expect(report).toEqual({ created: [], present: ['Account "Improvements"'], problems: [] });
  });

  it("creates nothing when everything is already there", async () => {
    const { client, create } = fakeClient(
      [
        { Id: "1", Name: "Shop", FullyQualifiedName: "Shop", Active: true },
        { Id: "2", Name: "Sponsored Programs", FullyQualifiedName: "Sponsored Programs", Active: true },
        { Id: "3", Name: "Woodworking", FullyQualifiedName: "Sponsored Programs:Woodworking", Active: true },
      ],
      [
        { Id: "7", Name: "Office expenses", FullyQualifiedName: "Office expenses", AccountType: "Expense", Active: true },
        { Id: "8", Name: "Merchant account fees", FullyQualifiedName: "Office expenses:Merchant account fees", AccountType: "Expense", Active: true },
        { Id: "9", Name: "Checking", FullyQualifiedName: "Checking", AccountType: "Bank", Active: true },
      ],
    );
    const report = await ensureSandboxLists(client, lists);

    expect(create).not.toHaveBeenCalled();
    expect(report.created).toEqual([]);
    expect(report.problems).toEqual([]);
    expect(report.present).toHaveLength(6);
  });

  it("reports, and never changes, an inactive record or an account of the wrong type", async () => {
    const { client, create } = fakeClient(
      [{ Id: "1", Name: "Shop", FullyQualifiedName: "Shop", Active: false }],
      [
        { Id: "9", Name: "Checking", FullyQualifiedName: "Checking", AccountType: "Credit Card", Active: true },
        { Id: "7", Name: "Office expenses", FullyQualifiedName: "Office expenses", AccountType: "Expense", Active: false },
      ],
    );
    const report = await ensureSandboxLists(client, { classes: ["Shop"], accounts: lists.accounts.slice(1) });

    expect(create).not.toHaveBeenCalled();
    expect(report.problems).toEqual([
      'Class "Shop" is inactive; make it active in QuickBooks',
      'Account "Office expenses" is inactive; make it active in QuickBooks',
      'Account "Checking" is Credit Card, not Bank',
    ]);
  });

  it("reports a child whose parent is neither listed nor in the sandbox", async () => {
    const { client, create } = fakeClient([], []);
    const report = await ensureSandboxLists(client, { classes: ["Missing:Child"], accounts: [{ name: "Gone:Leaf", accountType: "Expense" }] });

    expect(create).not.toHaveBeenCalled();
    expect(report.problems).toEqual(['Class "Missing:Child" needs its parent "Missing"', 'Account "Gone:Leaf" needs its parent "Gone"']);
  });
});

/** The fixture reads, over a sandbox with or without the Customer, `deposits` Deposits and a close date. */
function fixtureMethods(state: { customer: boolean; deposits: number; closeDate: string | null }) {
  return {
    customerNamed: vi.fn(async () => (state.customer ? { Id: "9", DisplayName: VENDORCHECK_CUSTOMER } : null)),
    accounts: vi.fn(async () => [
      { Id: "1", Name: "Checking", FullyQualifiedName: "Checking", AccountType: "Bank" },
      { Id: "2", Name: "Services", FullyQualifiedName: "Services", AccountType: "Income" },
      { Id: "3", Name: "Supplies", FullyQualifiedName: "Supplies", AccountType: "Expense" },
    ]),
    bookCloseDate: vi.fn(async () => state.closeDate),
    [CREATE]: vi.fn(async () => {
      state.deposits++;
      return { Id: String(1000 + state.deposits) };
    }),
  };
}

function fixtureClient(state: { customer: boolean; deposits: number; closeDate: string | null }) {
  const methods = fixtureMethods(state);
  const createList = vi.fn(async () => {
    state.customer = true;
    return { Id: "9" };
  });
  const query = vi.fn(async (sql: string) => {
    const max = Number(/MAXRESULTS (\d+)/.exec(sql)?.[1] ?? 100);
    return Array.from({ length: Math.min(state.deposits, max) }, (_, i) => ({ Id: String(i) }));
  });
  const client = { ...methods, query, [CREATE_SANDBOX_LIST]: createList } as unknown as SandboxSetupClient;
  return { client, createList, createTxn: methods[CREATE] };
}

describe("ensureVendorcheckFixtures", () => {
  it("rebuilds a reset sandbox: the Customer, and Deposits up to more than 100", async () => {
    const state = { customer: false, deposits: 9, closeDate: "2026-09-30" };
    const { client, createList, createTxn } = fixtureClient(state);
    const report = await ensureVendorcheckFixtures(client, "r1");

    expect(createList.mock.calls).toEqual([["Customer", { DisplayName: VENDORCHECK_CUSTOMER }]]);
    expect(createTxn).toHaveBeenCalledTimes(VENDORCHECK_MIN_DEPOSITS - 9);
    const [request, key] = createTxn.mock.calls[0] as unknown as [{ entity: string; fields: { depositToAccountId: string; memo: string } }, string];
    expect(request.entity).toBe("Deposit");
    expect(request.fields.depositToAccountId).toBe("1");
    expect(request.fields.memo).toContain("TEST-Vendorcheck");
    expect(key).toBe("vendorcheck:setupr1-9");
    expect(report.created).toEqual([`Customer "${VENDORCHECK_CUSTOMER}"`, `92 TEST-Vendorcheck Deposits, for ${VENDORCHECK_MIN_DEPOSITS} in all`]);
    expect(report.problems).toEqual([]);
  });

  it("creates nothing on a second run", async () => {
    const state = { customer: false, deposits: 0, closeDate: "2026-09-30" };
    const { client, createList, createTxn } = fixtureClient(state);
    await ensureVendorcheckFixtures(client, "r1");
    createList.mockClear();
    createTxn.mockClear();

    const again = await ensureVendorcheckFixtures(client, "r2");
    expect(createList).not.toHaveBeenCalled();
    expect(createTxn).not.toHaveBeenCalled();
    expect(again.created).toEqual([]);
  });

  it("reports open books as the one step for a person", async () => {
    const { client } = fixtureClient({ customer: true, deposits: VENDORCHECK_MIN_DEPOSITS, closeDate: null });
    const report = await ensureVendorcheckFixtures(client);

    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatch(/books are open.*Required password/);
  });
});

/** A sandbox that keeps what the setup creates, with QuickBooks' full names, so a second run sees the first run's lists. */
function statefulClient(classes: QboClass[] = [], accounts: QboAccount[] = []) {
  let next = 500;
  const fullName = (rows: { Id: string; FullyQualifiedName: string }[], body: Record<string, unknown>) => {
    const parentId = (body.ParentRef as { value: string } | undefined)?.value;
    const parent = rows.find((r) => r.Id === parentId);
    return parent ? `${parent.FullyQualifiedName}:${body.Name as string}` : (body.Name as string);
  };
  const create = vi.fn(async (entity: "Class" | "Account", body: Record<string, unknown>) => {
    const Id = String(next++);
    if (entity === "Class") classes.push({ Id, Name: body.Name as string, FullyQualifiedName: fullName(classes, body), Active: true });
    else accounts.push({ Id, Name: body.Name as string, FullyQualifiedName: fullName(accounts, body), AccountType: body.AccountType as string, Active: true });
    return { Id };
  });
  const query = vi.fn(async (sql: string) => {
    const start = Number(/STARTPOSITION (\d+)/.exec(sql)?.[1] ?? 1);
    const max = Number(/MAXRESULTS (\d+)/.exec(sql)?.[1] ?? 100);
    return accounts.slice(start - 1, start - 1 + max);
  });
  const client = {
    classes: vi.fn(async () => [...classes]),
    query,
    [CREATE_SANDBOX_LIST]: create,
    ...fixtureMethods({ customer: true, deposits: VENDORCHECK_MIN_DEPOSITS, closeDate: "2026-09-30" }),
  } as unknown as SandboxSetupClient;
  return { client, create, query };
}

describe("ensureSandboxLists run twice", () => {
  it("creates nothing on a second run in a row", async () => {
    const { client } = statefulClient();
    const first = await ensureSandboxLists(client, lists);
    const second = await ensureSandboxLists(client, lists);

    expect(first.created).toHaveLength(6);
    expect(second.created).toEqual([]);
    expect(second.problems).toEqual([]);
  });

  it("matches a record whose name differs in case or spacing, or that QuickBooks renamed on deactivating it", async () => {
    const { client, create } = statefulClient(
      [
        { Id: "1", Name: "sponsored  programs", FullyQualifiedName: "sponsored  programs", Active: true },
        { Id: "2", Name: "WOODWORKING", FullyQualifiedName: "sponsored  programs:WOODWORKING", Active: true },
        { Id: "3", Name: "Shop (deleted)", FullyQualifiedName: "Shop (deleted)", Active: false },
      ],
      [{ Id: "9", Name: " checking ", FullyQualifiedName: " checking ", AccountType: "Bank", Active: true }],
    );
    const report = await ensureSandboxLists(client, { classes: lists.classes, accounts: [lists.accounts[2]] });

    expect(create).not.toHaveBeenCalled();
    expect(report.problems).toEqual(['Class "Shop" is inactive; make it active in QuickBooks']);
    expect(report.present).toEqual(['Class "Sponsored Programs"', 'Class "Sponsored Programs:Woodworking"', 'Account "Checking"']);
  });

  it("reads every page of accounts, so an account past the first thousand is found", async () => {
    const filler = Array.from({ length: 1000 }, (_, i): QboAccount => ({ Id: `f${i}`, Name: `Filler ${i}`, FullyQualifiedName: `Filler ${i}`, AccountType: "Expense", Active: true }));
    const { client, create, query } = statefulClient([], [...filler, { Id: "9", Name: "Checking", FullyQualifiedName: "Checking", AccountType: "Bank", Active: true }]);
    const report = await ensureSandboxLists(client, { classes: [], accounts: [lists.accounts[2]] });

    expect(query).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
    expect(report.present).toEqual(['Account "Checking"']);
  });

  it("does not create a child under an inactive parent", async () => {
    const { client, create } = statefulClient([{ Id: "1", Name: "Sponsored Programs (deleted)", FullyQualifiedName: "Sponsored Programs (deleted)", Active: false }]);
    const report = await ensureSandboxLists(client, { classes: ["Sponsored Programs:Woodworking"], accounts: [] });

    expect(create).not.toHaveBeenCalled();
    expect(report.problems).toEqual(['Class "Sponsored Programs:Woodworking" needs its parent "Sponsored Programs"']);
  });
});

/** QuickBooks' answer to a create it refuses for the record itself: a 400 with business-validation code 6000. */
const refusal = () =>
  new QboRequestError("QBO create Account failed 400 (intuit_tid=t1)", 400, "t1", ["6000"], faultTextOf([{ Message: "A business validation error has occurred", Detail: "Another account is already using this name." }]));

describe("ensureSandboxLists when QuickBooks refuses a create", () => {
  it("reports the record with Intuit's message, carries on, and creates only what is still missing next run", async () => {
    const { client, create } = statefulClient();
    const real = create.getMockImplementation()!;
    create.mockImplementation(async (entity, body) => {
      if (body.Name === "Office expenses") throw refusal();
      return real(entity, body);
    });
    const first = await ensureSandboxLists(client, lists);

    expect(first.problems).toEqual([
      'Account "Office expenses" (Expense) was refused by QuickBooks (400, codes 6000): A business validation error has occurred: Another account is already using this name.',
      'Account "Office expenses:Merchant account fees" needs its parent "Office expenses"',
    ]);
    expect(first.created).toContain('Account "Checking"');

    create.mockImplementation(real);
    const second = await ensureSandboxLists(client, lists);
    expect(second.created).toEqual(['Account "Office expenses"', 'Account "Office expenses:Merchant account fees"']);
    expect(second.problems).toEqual([]);
  });

  it("stops on a failure that is not about the record, such as an expired login", async () => {
    const { client, create } = fakeClient([], []);
    create.mockRejectedValueOnce(new QboRequestError("QBO create Class failed 401 (intuit_tid=t2)", 401, "t2", []));

    await expect(ensureSandboxLists(client, lists)).rejects.toThrow(/401/);
  });
});

describe("runSandboxSetup", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints every problem and exits non-zero when a create was refused", async () => {
    const { client, create } = statefulClient();
    const real = create.getMockImplementation()!;
    create.mockImplementation(async (entity, body) => {
      if (body.Name === "Cash") throw refusal();
      return real(entity, body);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = await runSandboxSetup({ env: "sandbox", realmId: "1" }, { current: async () => "tok" }, client);

    expect(code).toBe(1);
    const printed = log.mock.calls.map(([line]) => String(line));
    expect(printed).toContain('PROBLEM  Account "Cash" (Bank) was refused by QuickBooks (400, codes 6000): A business validation error has occurred: Another account is already using this name.');
    expect(printed).toContain('CREATED  Account "Checking"');
  });
});

describe("DEV_SEED_ACCOUNTS", () => {
  // QuickBooks refuses these detail types on an account that could be a parent, which every top-level account is.
  const NO_PARENT_SUBTYPES = ["AccumulatedAmortization", "AccumulatedDepletion", "AccumulatedDepreciation"];

  it("gives no top-level account a detail type QuickBooks refuses on a parent", () => {
    const refused = DEV_SEED_ACCOUNTS.filter((a) => !a.name.includes(":") && NO_PARENT_SUBTYPES.includes(a.accountSubType ?? ""));
    expect(refused).toEqual([]);
  });

  it("keeps Accumulated depreciation by name as a top-level Fixed Asset of detail type OtherFixedAssets", () => {
    expect(DEV_SEED_ACCOUNTS).toContainEqual({ name: "Accumulated depreciation", accountType: "Fixed Asset", accountSubType: "OtherFixedAssets" });
  });
});

describe("assertSandboxSetupTarget", () => {
  const realm = { env: "sandbox" as const, realmId: "4620816365" };
  const env = { QBO_SANDBOX_REALM_ALLOWED: "4620816365", QBO_CLIENT_ID: "dev-id", QBO_DEV_CLIENT_ID: "dev-id" };

  it("allows the allowlisted sandbox realm with the development keys", () => {
    expect(() => assertSandboxSetupTarget(realm, env)).not.toThrow();
  });
  it("refuses the production API", () => {
    expect(() => assertSandboxSetupTarget({ ...realm, env: "production" }, env)).toThrow(/production QuickBooks API/);
  });
  it("refuses a realm that is not the allowlisted one, or no allowlist", () => {
    expect(() => assertSandboxSetupTarget({ ...realm, realmId: "999" }, env)).toThrow(/allowlisted sandbox realm/);
    expect(() => assertSandboxSetupTarget(realm, { ...env, QBO_SANDBOX_REALM_ALLOWED: undefined })).toThrow(/QBO_SANDBOX_REALM_ALLOWED/);
  });
  it("refuses keys that are not the development keys", () => {
    expect(() => assertSandboxSetupTarget(realm, { ...env, QBO_CLIENT_ID: "prod-id" })).toThrow(/development keys/);
  });
  it("checks the keys a refresher token came from in place of QBO_CLIENT_ID", () => {
    const dev = { ...env, QBO_CLIENT_ID: undefined };
    expect(() => assertSandboxSetupTarget(realm, dev, "dev-id")).not.toThrow();
    expect(() => assertSandboxSetupTarget(realm, dev, "prod-id")).toThrow(/development keys/);
  });
  it("refuses CHECKIN_ENV=prod", () => {
    expect(() => assertSandboxSetupTarget(realm, { ...env, CHECKIN_ENV: "prod" })).toThrow(/CHECKIN_ENV=prod/);
  });
});

describe("QuickBooksClient sandbox list create", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const tokens = { current: async () => "tok" };

  it("posts a Class to the sandbox and returns its Id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ Class: { Id: "42" } })));
    vi.stubGlobal("fetch", fetchMock);
    const client = new QuickBooksClient(tokens, { env: "sandbox", realmId: "123" });

    await expect(client[CREATE_SANDBOX_LIST]("Class", { Name: "Shop" })).resolves.toEqual({ Id: "42" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/sandbox-quickbooks\.api\.intuit\.com\/v3\/company\/123\/class\?/);
    expect(JSON.parse(init.body as string)).toEqual({ Name: "Shop" });
  });

  it("refuses the production company and a body naming the org", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("CHECKIN_ENV", "prod");
    const prod = new QuickBooksClient(tokens, { env: "production", realmId: "9" });
    await expect(prod[CREATE_SANDBOX_LIST]("Account", { Name: "X", AccountType: "Bank" })).rejects.toThrow(/only in the sandbox/);
    const sandbox = new QuickBooksClient(tokens, { env: "sandbox", realmId: "123" });
    await expect(sandbox[CREATE_SANDBOX_LIST]("Class", { Name: "Treehouse Shop" })).rejects.toThrow(/names the org/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
