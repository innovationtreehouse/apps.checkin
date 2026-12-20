import { describe, expect, it } from "vitest";
import { collectPayouts } from "../../lib/reconcile";
import { closedThroughOf } from "../../lib/outbox";
import { configureIncome } from "../../runtime";
import type { PayoutMirror } from "../../contract";

const mirror: PayoutMirror = {
  // 20:00 on 1 June in Chicago, already 2 June in UTC.
  paidPayoutsSince: async () => [{ payoutGid: "P1", issuedAt: new Date("2026-06-02T01:00:00Z"), status: "paid", netCents: 97, currency: "USD", source: "api" }],
  payout: async () => null,
  transactions: async () => [],
  orderLines: async () => [],
  orderSubtotals: async () => [],
  itemsSeen: async () => [],
};

const chicagoDay = async (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(at);

describe("collectPayouts", () => {
  it("dates a payout on the org's day it was issued", async () => {
    configureIncome({ orgDay: chicagoDay });
    const [fact] = await collectPayouts(mirror);
    expect(fact.payoutDate).toBe("2026-06-01");
  });
});

describe("closedThroughOf", () => {
  it("closes the org's day before a switch-on made in the org's evening", async () => {
    configureIncome({ orgDay: chicagoDay });
    // 20:00 on 1 June in Chicago: a payout issued later that evening is dated 1 June and must still post.
    expect(await closedThroughOf(null, new Date("2026-06-02T01:00:00Z"))).toBe("2026-05-31");
  });
});
