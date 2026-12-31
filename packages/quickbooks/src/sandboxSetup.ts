// Setup of the dev sandbox: the Classes and accounts the dev reset links (docs/ops/dev-instance.md,
// "Setup scripts") and the fixtures the vendor live checks need. Creates only what is missing; never
// changes or deletes an existing record.
import { asCents } from "@checkin/money";
import { QboRequestError, qbKey, type QuickBooksClient, type SandboxListEntity } from "./client";
import { assertQboClientId, assertQboTarget } from "./guard";
import { CREATE, CREATE_SANDBOX_LIST } from "./internal";
import type { QboAccount, QboClass, QboRealm } from "./types";

export interface SandboxLists {
  /** Class full names; a colon marks a sub-Class. */
  classes: readonly string[];
  /** Account full names with their QuickBooks account type and, optionally, detail type; a colon marks a sub-account. */
  accounts: readonly { name: string; accountType: string; accountSubType?: string }[];
}

export interface SandboxSetupReport {
  created: string[];
  present: string[];
  /** Records the setup cannot fix by creating: fix each by hand in QuickBooks. */
  problems: string[];
}

export type SandboxSetupClient = Pick<
  QuickBooksClient,
  "query" | "classes" | "accounts" | "customerNamed" | "bookCloseDate" | typeof CREATE | typeof CREATE_SANDBOX_LIST
>;

/** The Customer the vendor live checks read: QBO-11's name clash, and QBO-19's sign that the sandbox was not reset. */
export const VENDORCHECK_CUSTOMER = "TEST-Vendorcheck Customer";
/** QBO-09 needs more Deposits than QuickBooks' default page of 100. */
export const VENDORCHECK_MIN_DEPOSITS = 101;
/** What to run after Intuit resets the sandbox. */
export const SANDBOX_RECOVERY = "npm run sandbox-setup -w @checkin/quickbooks (on dev: the dev-setup workflow's sandbox-setup)";

export interface SandboxAccounts {
  bank: string;
  income: string;
  expense: string;
}

/** The Bank, Income and Expense accounts test entries book to, picked by type so no sample-company name is assumed. */
export async function sandboxAccounts(client: Pick<QuickBooksClient, "accounts">): Promise<SandboxAccounts> {
  const accounts = await client.accounts();
  const ofType = (type: string): string => {
    const hit = accounts.find((a) => a.AccountType === type && a.Active !== false && !a.FullyQualifiedName.includes(":"));
    if (!hit) throw new Error(`The sandbox has no active ${type} account`);
    return hit.Id;
  };
  return { bank: ofType("Bank"), income: ofType("Income"), expense: ofType("Expense") };
}

/**
 * Refuses unless the setup is pointed at the allowlisted sandbox company with the development keys:
 * QBO_ENVIRONMENT=sandbox, the realm equal to QBO_SANDBOX_REALM_ALLOWED, and QBO_CLIENT_ID equal to
 * QBO_DEV_CLIENT_ID. These are the checks the app makes on dev. `clientId` is the keys the token came
 * from: QBO_CLIENT_ID for a consent token file, the refresher's answer on dev.
 */
export function assertSandboxSetupTarget(realm: QboRealm, env: NodeJS.ProcessEnv = process.env, clientId = env.QBO_CLIENT_ID ?? ""): void {
  if (env.CHECKIN_ENV === "prod") throw new Error("The sandbox setup never runs with CHECKIN_ENV=prod");
  assertQboTarget({ checkinEnv: "dev", realm, sandboxRealmAllowed: env.QBO_SANDBOX_REALM_ALLOWED });
  assertQboClientId("dev", clientId, env.QBO_DEV_CLIENT_ID);
}

const depth = (name: string) => name.split(":").length;
const parentOf = (name: string) => name.split(":").slice(0, -1).join(":");
const leafOf = (name: string) => name.split(":").at(-1)!;
// QuickBooks names are unique ignoring case, and an inactive record is renamed "Name (deleted)".
const keyOf = (name: string) =>
  name
    .split(":")
    .map((part) => part.replace(/\s*\(deleted\)\s*$/i, "").trim().replace(/\s+/g, " ").toLowerCase())
    .join(":");
const PAGE_SIZE = 1000;

// The Active filter reads inactive accounts too, which accounts() leaves out: an inactive one with a listed name would make the create fail.
async function allAccounts(client: SandboxSetupClient): Promise<QboAccount[]> {
  const out: QboAccount[] = [];
  for (let start = 1; ; start += PAGE_SIZE) {
    const page = await client.query<QboAccount>(`SELECT * FROM Account WHERE Active IN (true, false) STARTPOSITION ${start} MAXRESULTS ${PAGE_SIZE}`);
    out.push(...page);
    if (page.length < PAGE_SIZE) return out;
  }
}

/**
 * Creates one record and answers its Id, or null after reporting a create QuickBooks refused for the
 * record itself (a 4xx with a fault). The bodies carry only setup config, so Intuit's text is safe to print.
 */
async function tryCreate(client: SandboxSetupClient, entity: SandboxListEntity, body: Record<string, unknown>, what: string, report: SandboxSetupReport): Promise<string | null> {
  try {
    return (await client[CREATE_SANDBOX_LIST](entity, body)).Id;
  } catch (e) {
    if (!(e instanceof QboRequestError) || e.kind !== "data") throw e;
    const fault = e.faultText?.reveal().replace(/\n/g, "; ") ?? "no fault message";
    report.problems.push(`${what} was refused by QuickBooks (${e.status}, codes ${e.codes.join(",") || "none"}): ${fault}`);
    return null;
  }
}

/** Creates each listed Class and account the sandbox lacks, parents before children. */
export async function ensureSandboxLists(client: SandboxSetupClient, lists: SandboxLists): Promise<SandboxSetupReport> {
  const report: SandboxSetupReport = { created: [], present: [], problems: [] };

  const classes = new Map((await client.classes()).map((c): [string, QboClass] => [keyOf(c.FullyQualifiedName), c]));
  for (const name of [...lists.classes].sort((a, b) => depth(a) - depth(b))) {
    const found = classes.get(keyOf(name));
    if (found) {
      if (found.Active === false) report.problems.push(`Class "${name}" is inactive; make it active in QuickBooks`);
      else report.present.push(`Class "${name}"`);
      continue;
    }
    const parent = depth(name) > 1 ? classes.get(keyOf(parentOf(name))) : undefined;
    if (depth(name) > 1 && (!parent || parent.Active === false)) {
      report.problems.push(`Class "${name}" needs its parent "${parentOf(name)}"`);
      continue;
    }
    const body = { Name: leafOf(name), ...(parent && { SubClass: true, ParentRef: { value: parent.Id } }) };
    const Id = await tryCreate(client, "Class", body, `Class "${name}"`, report);
    if (!Id) continue;
    classes.set(keyOf(name), { Id, Name: leafOf(name), FullyQualifiedName: name, Active: true });
    report.created.push(`Class "${name}"`);
  }

  const accounts = new Map((await allAccounts(client)).map((a): [string, QboAccount] => [keyOf(a.FullyQualifiedName), a]));
  for (const { name, accountType, accountSubType } of [...lists.accounts].sort((a, b) => depth(a.name) - depth(b.name))) {
    const found = accounts.get(keyOf(name));
    if (found) {
      if (found.Active === false) report.problems.push(`Account "${name}" is inactive; make it active in QuickBooks`);
      else if (found.AccountType !== accountType) report.problems.push(`Account "${name}" is ${found.AccountType ?? "untyped"}, not ${accountType}`);
      else report.present.push(`Account "${name}"`);
      continue;
    }
    const parent = depth(name) > 1 ? accounts.get(keyOf(parentOf(name))) : undefined;
    if (depth(name) > 1 && (!parent || parent.Active === false)) {
      report.problems.push(`Account "${name}" needs its parent "${parentOf(name)}"`);
      continue;
    }
    const body = {
      Name: leafOf(name),
      AccountType: accountType,
      ...(accountSubType && { AccountSubType: accountSubType }),
      ...(parent && { SubAccount: true, ParentRef: { value: parent.Id } }),
    };
    const Id = await tryCreate(client, "Account", body, `Account "${name}" (${accountType})`, report);
    if (!Id) continue;
    accounts.set(keyOf(name), { Id, Name: leafOf(name), FullyQualifiedName: name, AccountType: accountType, Active: true });
    report.created.push(`Account "${name}"`);
  }
  return report;
}

/**
 * Creates the live checks' fixtures the sandbox lacks: the Customer VENDORCHECK_CUSTOMER, and
 * TEST-Vendorcheck Deposits up to VENDORCHECK_MIN_DEPOSITS. Open books are reported as a problem:
 * the checks need them closed with "Required password", which only QuickBooks' settings can set.
 */
export async function ensureVendorcheckFixtures(client: SandboxSetupClient, run = String(Date.now())): Promise<SandboxSetupReport> {
  const report: SandboxSetupReport = { created: [], present: [], problems: [] };
  const customer = `Customer "${VENDORCHECK_CUSTOMER}"`;
  if (await client.customerNamed(VENDORCHECK_CUSTOMER)) report.present.push(customer);
  else if (await tryCreate(client, "Customer", { DisplayName: VENDORCHECK_CUSTOMER }, customer, report)) report.created.push(customer);

  const held = (await client.query<{ Id: string }>(`SELECT * FROM Deposit MAXRESULTS ${VENDORCHECK_MIN_DEPOSITS}`)).length;
  if (held >= VENDORCHECK_MIN_DEPOSITS) {
    report.present.push(`more than ${VENDORCHECK_MIN_DEPOSITS - 1} Deposits`);
  } else {
    const { bank, income } = await sandboxAccounts(client);
    const txnDate = new Date().toISOString().slice(0, 10);
    for (let i = held; i < VENDORCHECK_MIN_DEPOSITS; i++) {
      await client[CREATE](
        { entity: "Deposit", fields: { txnDate, depositToAccountId: bank, lines: [{ amountCents: asCents(1_00), accountId: income }], memo: "TEST-Vendorcheck page-size fixture" } },
        qbKey("vendorcheck", `setup${run}-${i}`),
      );
    }
    report.created.push(`${VENDORCHECK_MIN_DEPOSITS - held} TEST-Vendorcheck Deposits, for ${VENDORCHECK_MIN_DEPOSITS} in all`);
  }

  if ((await client.bookCloseDate()) === null) {
    report.problems.push(
      'The sandbox books are open. In QuickBooks: Settings → Account and settings → Advanced → Close the books, a closing date before today (2026-09-30 before a reset), "Required password"',
    );
  } else {
    report.present.push("closed books");
  }
  return report;
}
