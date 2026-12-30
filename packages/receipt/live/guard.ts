// The workflow's guard step: refuses, before any Gmail read, a token for any mailbox but the
// allowlisted dev one, or one carrying any scope but gmail.readonly.
import { assertReadonly, live, loadLiveTarget } from "./target";

try {
  const { probe } = live(loadLiveTarget());
  assertReadonly((await probe.tokenInfo()).scopes);
  console.log("Gmail live checks: the three guards pass");
} catch (e) {
  console.error(`Gmail live checks refused: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
