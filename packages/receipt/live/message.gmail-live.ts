// GMAIL-02, 09 and 10: checks on the newest message of the last SAMPLE_DAYS days sent from
// outside Google. With no such message each test is skipped, which the report job counts as "no
// sample". Read-only: the GMAIL-02 label change names no label, so it changes nothing even if
// Gmail allowed it.
import { describe, expect, it, type TestContext } from "vitest";
import { parseRawMail } from "../src/lib/rawMail";
import { fromAddress, googleResults } from "../src/services/mailIntake";
import { SAMPLE_DAYS, live } from "./target";

const { reader, probe } = live();

// Google's own notices to the mailbox are delivered inside Google and carry no Authentication-Results.
const fromGoogle = (address: string | null) => /@(.+\.)?google\.com$/i.test(address ?? "");

let newestRead: Promise<string | undefined> | undefined;
async function newestFromOutside(): Promise<string | undefined> {
  for (const id of (await reader.listRecent(SAMPLE_DAYS)).reverse()) {
    if (!fromGoogle(fromAddress((await headersOf(id)).headers))) return id;
  }
  return undefined;
}
// Read inside each test, not in a beforeAll: a failed hook marks every test skipped, which reads as no sample.
const newest = async (ctx: TestContext): Promise<string> => {
  const id = await (newestRead ??= newestFromOutside());
  if (!id) ctx.skip();
  return id!;
};
const headersOf = async (id: string) => {
  const { raw, internalDate } = await reader.getRaw(id);
  return { raw, headers: (await parseRawMail(id, internalDate, raw)).payload.headers ?? [] };
};

describe("the newest message from outside Google", () => {
  it("[GMAIL-02] changing its labels with the token is refused with 403", async (ctx) => {
    expect(await probe.labelChangeStatus(await newest(ctx))).toBe(403);
  });

  it("[GMAIL-09] format=raw returns the whole RFC 822 message", async (ctx) => {
    const { raw, headers } = await headersOf(await newest(ctx));
    const names = new Set(headers.map((h) => h.name.toLowerCase()));
    expect(["from", "date", "received"].filter((n) => !names.has(n))).toEqual([]);
    expect(/\r?\n\r?\n/.test(raw.toString("latin1"))).toBe(true);
  });

  it("[GMAIL-10] the topmost Authentication-Results is Google's, with one dmarc result and parseable dkim results", async (ctx) => {
    const { headers } = await headersOf(await newest(ctx));
    const results = googleResults(headers);
    expect(results).not.toBeNull();
    expect(results!.filter((r) => r.method.toLowerCase() === "dmarc")).toHaveLength(1);
    expect(results!.filter((r) => r.method.toLowerCase() === "dkim").every((r) => r.result.length > 0)).toBe(true);
  });
});
