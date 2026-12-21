// Creates, where missing, the Classes and accounts the dev reset's link step looks up in the sandbox
// (docs/ops/dev-instance.md, "Setup scripts") and the vendor live checks' fixtures. Safe to run again:
// it never changes or deletes a record. Run it once, again whenever the reset reports a Class or
// account it cannot find, and after Intuit resets the sandbox (the live checks' QBO-19 fails).
// Run: npm run sandbox-setup -w @checkin/quickbooks
// Needs QBO_TOKEN_FILE (from `npm run consent`), QBO_ENVIRONMENT=sandbox, QBO_SANDBOX_REALM_ALLOWED,
// QBO_CLIENT_ID and QBO_DEV_CLIENT_ID. On dev, checkin-app/scripts/dev-sandbox-setup.ts runs the same
// setup with the refresher's token.
import { qboEnvFromEnv } from "../src/client";
import { assertSandboxSetupTarget } from "../src/sandboxSetup";
import { fileAccessTokenSource, loadTokens, tokenFileFromEnv } from "../src/local";
import { runSandboxSetup } from "./sandboxSetupRun";

const tokenFile = tokenFileFromEnv();
const saved = loadTokens(tokenFile);
if (!saved) throw new Error(`No QBO tokens at ${tokenFile}; run \`npm run consent -w @checkin/quickbooks\` first`);
const realm = { env: qboEnvFromEnv(), realmId: saved.realmId };
assertSandboxSetupTarget(realm);
process.exit(await runSandboxSetup(realm, fileAccessTokenSource(tokenFile)));
