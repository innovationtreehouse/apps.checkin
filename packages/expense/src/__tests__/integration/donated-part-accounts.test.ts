/** A donated part resolves to the account the org's rules would give the same purchase, or carries why it can't. */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { resolveDonatedPartAccounts } from "../../services/donatedPartAccounts";
import { bindPorts, catalogResolving, seedAccountMapping, ORG } from "../helpers/seed";

const CABLE = "0000000000017";
const OTHER = "0000000000024";
const UNKNOWN = "0000000000031";

let itemLookups: string[];

beforeEach(async () => {
  await db.accountMapping.deleteMany({});
  itemLookups = [];
  const catalog = catalogResolving({ 1: CABLE, 2: OTHER });
  bindPorts({
    catalog: {
      ...catalog,
      getItem: async (gtin13: string) => {
        itemLookups.push(gtin13);
        return catalog.getItem(gtin13);
      },
    },
  });
});

describeDb("resolveDonatedPartAccounts", () => {
  it("books a part through the one rule that covers its category, and prefers a rule naming its GTIN", async () => {
    await seedAccountMapping({ category: "Hardware", qbAccount: "500" });
    await seedAccountMapping({ partNumber: OTHER, qbAccount: "510" });

    expect(
      await resolveDonatedPartAccounts(ORG, [
        { lineId: 1, gtin13: CABLE, isCapital: false },
        { lineId: 2, gtin13: OTHER, isCapital: false },
      ]),
    ).toEqual([
      { lineId: 1, accountId: "500" },
      { lineId: 2, accountId: "510" },
    ]);
  });

  it("books donated equipment only through a rule marked capital", async () => {
    await seedAccountMapping({ category: "Hardware", qbAccount: "500" });
    expect(await resolveDonatedPartAccounts(ORG, [{ lineId: 1, gtin13: CABLE, isCapital: true }])).toEqual([
      { lineId: 1, reason: "No account rule marked capital covers this donated equipment" },
    ]);

    await seedAccountMapping({ category: "Hardware", isCapital: true, qbAccount: "1500" });
    expect(await resolveDonatedPartAccounts(ORG, [{ lineId: 1, gtin13: CABLE, isCapital: true }])).toEqual([{ lineId: 1, accountId: "1500" }]);
  });

  it("matches as a part that is not delayed", async () => {
    await seedAccountMapping({ isDelayed: true, qbAccount: "600" });
    await seedAccountMapping({ isDelayed: false, qbAccount: "610" });
    expect(await resolveDonatedPartAccounts(ORG, [{ lineId: 1, gtin13: CABLE, isCapital: false }])).toEqual([{ lineId: 1, accountId: "610" }]);
  });

  it("names the count when several rules match, and says so when none does", async () => {
    await seedAccountMapping({ category: "Hardware", qbAccount: "500" });
    await seedAccountMapping({ subcategory: "Cables", qbAccount: "520" });
    expect(await resolveDonatedPartAccounts(ORG, [{ lineId: 1, gtin13: CABLE, isCapital: false }])).toEqual([
      { lineId: 1, reason: "2 account rules match this part" },
    ]);

    await db.accountMapping.deleteMany({});
    expect(await resolveDonatedPartAccounts(ORG, [{ lineId: 1, gtin13: CABLE, isCapital: false }])).toEqual([
      { lineId: 1, reason: "No account rule covers this part" },
    ]);
  });

  it("gives a part the catalog doesn't know a reason instead of a catch-all account", async () => {
    await seedAccountMapping({ qbAccount: "999" });
    expect(await resolveDonatedPartAccounts(ORG, [{ lineId: 3, gtin13: UNKNOWN, isCapital: false }])).toEqual([
      { lineId: 3, reason: "The catalog has no category and subcategory for this part" },
    ]);
  });

  it("reads only the caller's org's rules", async () => {
    await seedAccountMapping({ orgId: "org-2", qbAccount: "700" });
    expect(await resolveDonatedPartAccounts(ORG, [{ lineId: 1, gtin13: CABLE, isCapital: false }])).toEqual([
      { lineId: 1, reason: "No account rule covers this part" },
    ]);
  });

  it("answers no parts without reading the catalog", async () => {
    expect(await resolveDonatedPartAccounts(ORG, [])).toEqual([]);
    expect(itemLookups).toEqual([]);
  });
});
