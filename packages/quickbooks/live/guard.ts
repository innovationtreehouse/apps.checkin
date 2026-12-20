// The workflow's guard step: refuses, before any QuickBooks call, a token for any company but
// the allowlisted sandbox or from any keys but the development ones.
import { loadLiveTarget } from "./target";

try {
  loadLiveTarget();
  console.log("QuickBooks live checks: the three guards pass");
} catch (e) {
  console.error(`QuickBooks live checks refused: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
