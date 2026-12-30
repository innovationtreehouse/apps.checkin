// The sandbox setup's body, shared by the local entry (sandbox-setup.ts, a consent token file) and dev's
// (checkin-app/scripts/dev-sandbox-setup.ts, the refresher's token). Each entry runs
// assertSandboxSetupTarget before calling it.
import { QuickBooksClient } from "../src/client";
import { BOOKS_MAP_ROLES } from "../src/booksMap";
import { BOOKS_MAP_ROLE_ACCOUNT_TYPES } from "../src/accountTypes";
import { ensureSandboxLists, ensureVendorcheckFixtures, type SandboxSetupClient } from "../src/sandboxSetup";
import type { AccessTokenSource, QboRealm } from "../src/types";
import {
  DEV_SEED_ACCOUNTS,
  DEV_SEED_BUCKET_CLASSES,
  DEV_SEED_CLASSES,
  DEV_SEED_ROLE_ACCOUNTS,
} from "../../../checkin-app/src/lib/dev/linkNames";

/** Creates what is missing and prints the report; answers the exit code, 1 when any record failed or needs fixing by hand. */
export async function runSandboxSetup(
  realm: QboRealm,
  tokens: AccessTokenSource,
  client: SandboxSetupClient = new QuickBooksClient(tokens, realm),
): Promise<number> {
  for (const role of BOOKS_MAP_ROLES) {
    const name = DEV_SEED_ROLE_ACCOUNTS[role];
    const account = DEV_SEED_ACCOUNTS.find((a) => a.name === name);
    if (!account || !BOOKS_MAP_ROLE_ACCOUNT_TYPES[role].includes(account.accountType)) {
      throw new Error(`linkNames.ts: ${role}'s account "${name}" must be in DEV_SEED_ACCOUNTS as ${BOOKS_MAP_ROLE_ACCOUNT_TYPES[role].join(" or ")}`);
    }
  }
  const lists = await ensureSandboxLists(client, {
    classes: [...new Set([...DEV_SEED_CLASSES, ...Object.values(DEV_SEED_BUCKET_CLASSES)])],
    accounts: DEV_SEED_ACCOUNTS,
  });
  const fixtures = await ensureVendorcheckFixtures(client);
  const report = {
    created: [...lists.created, ...fixtures.created],
    present: [...lists.present, ...fixtures.present],
    problems: [...lists.problems, ...fixtures.problems],
  };
  for (const what of report.created) console.log(`CREATED  ${what}`);
  console.log(`${report.present.length} already present`);
  for (const what of report.problems) console.log(`PROBLEM  ${what}`);
  return report.problems.length ? 1 : 0;
}
