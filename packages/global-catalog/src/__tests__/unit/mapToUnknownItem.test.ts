/** Mapping a provisional item needs a real catalog item. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import { configureCatalog } from "../../runtime";
import { mapToExisting } from "../../routes/provisionalItems";

beforeEach(resetDb);

describeDb("mapping a provisional item to a GTIN the catalog doesn't have", () => {
  it("is refused, and leaves the proposal unreviewed", async () => {
    configureCatalog({
      auth: { getPrincipal: async () => ({ id: 7, name: "Riley Reviewer" }) },
      org: async () => ({ id: "org-1", name: "Org One" }),
    });
    const { id } = await prisma.provisionalItem.create({
      data: { orgId: "org-2", orgName: "Org Two", localUserId: 3, provisionalGtin13: "0200000100005", proposedName: "Widget", proposedUsageBehavior: "Durable" },
    });

    const req = new Request("http://test", { method: "POST", body: JSON.stringify({ realGtin13: "0099999999994" }) });
    await expect(mapToExisting({ req, params: { id: String(id) } })).rejects.toMatchObject({ status: 400, message: "Item not found in catalog" });

    expect(await prisma.provisionalItem.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: "pending", resultGtin13: null, reviewedByUserId: null, reviewedAt: null,
    });
    expect(await prisma.provisionalItemMappingLog.count()).toBe(0);
    expect(await prisma.orgEvent.count()).toBe(0);
  });
});
