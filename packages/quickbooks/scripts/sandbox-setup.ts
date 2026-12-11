// Creates the Classes and accounts the dev reset's link step looks up in the sandbox, where missing
// (docs/in-design/DEV_RESET.md, "QuickBooks sandbox"). Safe to run again: it never changes or deletes
// a record. Run it once, and again whenever the reset reports a Class or account it cannot find.
// Run: npm run sandbox-setup -w @checkin/quickbooks
// Needs QBO_TOKEN_FILE (from `npm run consent`), QBO_ENVIRONMENT=sandbox, QBO_SANDBOX_REALM_ALLOWED,
// QBO_CLIENT_ID and QBO_DEV_CLIENT_ID.
import { QuickBooksClient, qboEnvFromEnv } from "../src/client";
import { BOOKS_MAP_ROLES } from "../src/booksMap";
import { BOOKS_MAP_ROLE_ACCOUNT_TYPES } from "../src/accountTypes";
import { assertSandboxSetupTarget, ensureSandboxLists } from "../src/sandboxSetup";
import { fileAccessTokenSource, loadTokens, tokenFileFromEnv } from "../src/local";
import {
  DEV_SEED_ACCOUNTS,
  DEV_SEED_BUCKET_CLASSES,
  DEV_SEED_CLASSES,
  DEV_SEED_ROLE_ACCOUNTS,
} from "../../../checkin-app/src/lib/dev/linkNames";

const tokenFile = tokenFileFromEnv();
const saved = loadTokens(tokenFile);
if (!saved) throw new Error(`No QBO tokens at ${tokenFile}; run \`npm run consent -w @checkin/quickbooks\` first`);
const realm = { env: qboEnvFromEnv(), realmId: saved.realmId };
assertSandboxSetupTarget(realm);

for (const role of BOOKS_MAP_ROLES) {
  const name = DEV_SEED_ROLE_ACCOUNTS[role];
  const account = DEV_SEED_ACCOUNTS.find((a) => a.name === name);
  if (!account || !BOOKS_MAP_ROLE_ACCOUNT_TYPES[role].includes(account.accountType)) {
    throw new Error(`linkNames.ts: ${role}'s account "${name}" must be in DEV_SEED_ACCOUNTS as ${BOOKS_MAP_ROLE_ACCOUNT_TYPES[role].join(" or ")}`);
  }
}

const client = new QuickBooksClient(fileAccessTokenSource(tokenFile), realm);
const report = await ensureSandboxLists(client, {
  classes: [...new Set([...DEV_SEED_CLASSES, ...Object.values(DEV_SEED_BUCKET_CLASSES)])],
  accounts: DEV_SEED_ACCOUNTS,
});
for (const what of report.created) console.log(`CREATED  ${what}`);
console.log(`${report.present.length} already present`);
for (const what of report.problems) console.log(`PROBLEM  ${what}`);
process.exit(report.problems.length ? 1 : 0);
