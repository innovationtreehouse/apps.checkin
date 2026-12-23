/** Rejecting a submission needs a reason with text in it. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import { configureCatalog } from "../../runtime";
import type { CatalogRouteCtx } from "../../contract";
import * as proposals from "../../routes/proposals";
import * as provisionals from "../../routes/provisionalItems";

const GTIN = "0011111111116";
const SUBMITTER = { orgId: "org-2", orgName: "Org Two", localUserId: 3 };

const rejecting = (id: number, rejectionReason: string): CatalogRouteCtx => ({
  req: new Request("http://test/api/catalog", { method: "POST", body: JSON.stringify({ rejectionReason }) }),
  params: { id: String(id) },
});

beforeEach(async () => {
  await resetDb();
  configureCatalog({
    auth: { getPrincipal: async () => ({ id: 7, name: "Riley Reviewer" }) },
    org: async () => ({ id: "org-1", name: "Org One" }),
  });
});

describeDb("rejecting a provisional item", () => {
  const file = () =>
    prisma.provisionalItem.create({ data: { ...SUBMITTER, provisionalGtin13: "0200000100005", proposedName: "Widget", proposedUsageBehavior: "Durable" } });
  const stored = (id: number) => prisma.provisionalItem.findUniqueOrThrow({ where: { id } });

  it("refuses a reason of only spaces and leaves it pending", async () => {
    const { id } = await file();
    await expect(provisionals.reject(rejecting(id, "   "))).rejects.toMatchObject({ status: 400, fields: ["rejectionReason"] });
    expect(await stored(id)).toMatchObject({ status: "pending", rejectionReason: null });
  });

  it("stores the reason without its outer spaces", async () => {
    const { id } = await file();
    await provisionals.reject(rejecting(id, "  Too specific "));
    expect(await stored(id)).toMatchObject({ status: "rejected", rejectionReason: "Too specific" });
  });
});

describeDb("rejecting an item-reference proposal", () => {
  const file = async () => {
    const { id: categoryId } = await prisma.category.create({ data: { name: "Tools", letter: "T" } });
    const { id: subcategoryId } = await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId } });
    await prisma.item.create({ data: { gtin13: GTIN, name: "Drill", categoryId, subcategoryId, sequence: 1, usageBehavior: "Durable" } });
    return prisma.itemReferenceProposal.create({ data: { ...SUBMITTER, gtin13: GTIN, partNumber: "P-1" } });
  };
  const stored = (id: number) => prisma.itemReferenceProposal.findUniqueOrThrow({ where: { id } });

  it("refuses a reason of only spaces and leaves it pending", async () => {
    const { id } = await file();
    await expect(proposals.reject(rejecting(id, "   "))).rejects.toMatchObject({ status: 400, fields: ["rejectionReason"] });
    expect(await stored(id)).toMatchObject({ status: "pending", rejectionReason: null });
  });

  it("stores the reason without its outer spaces", async () => {
    const { id } = await file();
    await proposals.reject(rejecting(id, "  Wrong part "));
    expect(await stored(id)).toMatchObject({ status: "rejected", rejectionReason: "Wrong part" });
  });
});
