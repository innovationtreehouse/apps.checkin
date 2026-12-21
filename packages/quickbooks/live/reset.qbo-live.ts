// QBO-19: the reset check. A test, not a hook: a failed hook marks tests skipped, which files no issue.
import { expect, it } from "vitest";
import { SANDBOX_RECOVERY, VENDORCHECK_CUSTOMER } from "../src/sandboxSetup";
import { sandboxIntact } from "./reset";
import { liveClient } from "./target";

it(`[QBO-19] the sandbox holds ${VENDORCHECK_CUSTOMER}; if not, QuickBooks sandbox was reset: run ${SANDBOX_RECOVERY}`, async () => {
  expect(await sandboxIntact(liveClient()), `QuickBooks sandbox was reset: run ${SANDBOX_RECOVERY}`).toBe(true);
});
