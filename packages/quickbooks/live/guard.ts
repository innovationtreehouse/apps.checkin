// The workflow's guard step: refuses, before any QuickBooks call, a token for any company but
// the allowlisted sandbox or from any keys but the development ones.
import { SANDBOX_RECOVERY } from "../src/sandboxSetup";
import { loadLiveTarget } from "./target";

try {
  loadLiveTarget();
  console.log("QuickBooks live checks: the three guards pass");
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  console.error(`QuickBooks live checks refused: ${message}`);
  if (/allowlisted sandbox realm/.test(message)) {
    console.error(
      `::error::QuickBooks sandbox was reset or replaced: the token is for another company. Re-run the dev refresher's consent against the sandbox, set QBO_SANDBOX_REALM_ALLOWED to its realm, then run ${SANDBOX_RECOVERY}`,
    );
  }
  process.exit(1);
}
