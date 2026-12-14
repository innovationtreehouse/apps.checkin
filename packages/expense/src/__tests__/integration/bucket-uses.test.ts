/**
 * What in expense still needs a bucket: lines on an open expense and parts mapped to it. A closed
 * expense and a provisional part the catalog resolved to a real part don't count.
 */
import { it, expect } from "vitest";
import { describeDb } from "../helpers/db";
import { ORG, seedApproval, seedExpense, seedLineItem, seedPartOwner } from "../helpers/seed";
import { db } from "../../db";
import { unfinishedBucketUses } from "../../services/bucketUses";

const BUCKET = 7;
const OTHER = 8;

async function lineIn(state: string, budgetOwnerId: number) {
  const id = await seedExpense({ state });
  await seedApproval(id, await seedLineItem(id), { budgetOwnerId });
}

describeDb("expense unfinishedBucketUses", () => {
  it("is empty for a bucket nothing points at", async () => {
    await lineIn("owner_approval", OTHER);
    expect(await unfinishedBucketUses(BUCKET)).toEqual([]);
  });

  it("counts open lines and part maps; not closed expenses", async () => {
    await lineIn("owner_approval", BUCKET);
    await lineIn("qb_pending", BUCKET);
    for (const closed of ["qb_complete", "qb_skipped", "rejected"]) await lineIn(closed, BUCKET);
    await seedPartOwner({ gtin13: "0000000000017", budgetOwnerId: BUCKET });
    await seedPartOwner({ gtin13: "0000000000024", budgetOwnerId: OTHER });
    expect(await unfinishedBucketUses(BUCKET)).toEqual([
      { what: "open expense lines", count: 2, where: "Finance › Expenses" },
      { what: "parts mapped to it for future receipts", count: 1, where: "Finance › Part Buckets" },
    ]);
  });

  it("leaves out a part map on a provisional part the catalog resolved to a real part", async () => {
    await db.provisionalItemMap.create({ data: { orgId: ORG, provisionalGtin13: "2000000001239", status: "approved", resolvedToGtin13: "4006381333931" } });
    await seedPartOwner({ gtin13: "2000000001239", budgetOwnerId: BUCKET });
    expect(await unfinishedBucketUses(BUCKET)).toEqual([]);
  });
});
