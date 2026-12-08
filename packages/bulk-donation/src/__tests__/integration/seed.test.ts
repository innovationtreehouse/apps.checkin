/** The dev seed writes its rules, files and gift of goods once, and a second run writes nothing. */
import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { configureBulkDonation } from "../../runtime";
import { seedBulkDonation, type BulkDonationSeed } from "../../seed";
import { TEST_OWNERS } from "../helpers/factories";

const GTIN = "0011111111116";

describeDb("seedBulkDonation", () => {
  it("seeds rules, a comment rule, both export layouts and a loaded gift, once", async () => {
    const orgId = `seed-${randomUUID()}`;
    configureBulkDonation({
      auth: { getPrincipal: async () => ({ id: 1, name: "seeder" }) },
      org: async () => ({ id: orgId, name: "Seed Org" }),
      owners: { list: async () => TEST_OWNERS },
      catalog: { search: async () => [], getItem: async (g) => (g === GTIN ? { gtin13: GTIN, name: "Drill" } : null) },
      inventory: { apply: async () => {}, failureReason: async () => null },
    });
    const seed: BulkDonationSeed = {
      accounts: { individual: "1", matching: "2", volunteering: "3" },
      commentBucketId: 1,
      goods: [{ gtin13: GTIN, quantity: 2, description: "Cordless drill", suggestedValueCents: 5000 }],
      actor: { id: 1, name: "seeder" },
    };

    await seedBulkDonation(orgId, seed);
    await seedBulkDonation(orgId, seed);

    const where = { where: { orgId } };
    expect(await db.accountMap.count(where)).toBe(3);
    expect(await db.transactionCommentRule.count(where)).toBe(1);
    expect(await db.uploadedFile.count(where)).toBe(2);
    expect(await db.transaction.count(where)).toBeGreaterThan(0);
    const [gift, ...rest] = await db.manualInKindDonation.findMany(where);
    expect(rest).toHaveLength(0);
    expect(gift.inventoryLoadedAt).not.toBeNull();
  });
});
