// QBO-19's reset sign, read once per file: Intuit's reset removes VENDORCHECK_CUSTOMER with every other fixture.
import { beforeEach } from "vitest";
import type { QuickBooksClient } from "../src/client";
import { VENDORCHECK_CUSTOMER } from "../src/sandboxSetup";

let read: Promise<boolean> | undefined;

/** True while the sandbox still holds VENDORCHECK_CUSTOMER. A failed read is not kept, so the next test reads again. */
export const sandboxIntact = (client: QuickBooksClient): Promise<boolean> =>
  (read ??= client.customerNamed(VENDORCHECK_CUSTOMER).then(
    (c) => c !== null,
    (e: unknown) => {
      read = undefined;
      throw e;
    },
  ));

/** Skips each test of the file after a reset, so QBO-19 alone reports it. */
export function skipAfterReset(client: QuickBooksClient): void {
  beforeEach(async (ctx) => {
    if (!(await sandboxIntact(client))) ctx.skip();
  });
}
