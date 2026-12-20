// One-time setup of the dev sandbox's Classes and accounts (docs/in-design/DEV_RESET.md, "QuickBooks
// sandbox"). Creates only what is missing; never changes or deletes an existing record.
import { QboRequestError, type QuickBooksClient } from "./client";
import { assertQboClientId, assertQboTarget } from "./guard";
import { CREATE_SANDBOX_LIST } from "./internal";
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

export type SandboxSetupClient = Pick<QuickBooksClient, "query" | "classes" | typeof CREATE_SANDBOX_LIST>;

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
async function tryCreate(client: SandboxSetupClient, entity: "Class" | "Account", body: Record<string, unknown>, what: string, report: SandboxSetupReport): Promise<string | null> {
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
