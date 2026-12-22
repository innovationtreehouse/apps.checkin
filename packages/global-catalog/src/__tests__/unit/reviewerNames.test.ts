/** A review decision that writes an item or a reference records the reviewer on it. Real Postgres; describeDb skips without one. */
import { beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { prisma } from "../../db";
import { configureCatalog } from "../../runtime";
import type { CatalogRouteCtx } from "../../contract";
import { accept } from "../../routes/conversionChallenges";
import { approve } from "../../routes/provisionalItems";
import { resolve } from "../../routes/referenceConflicts";

const DRILL = "0011111111116";
const HAMMER = "0022222222223";
const REVIEWER = { id: 7, name: "Riley Reviewer" };
const EARLIER = { updatedByUserId: 1, updatedByUsername: "Eli Editor" };
const BY_REVIEWER = { updatedByUserId: REVIEWER.id, updatedByUsername: REVIEWER.name };

const write = (body: object, id: number): CatalogRouteCtx => ({
  req: new Request("http://test/api/catalog", { method: "POST", body: JSON.stringify(body) }),
  params: { id: String(id) },
});

describeDb("the reviewer's name", () => {
  let categoryId: number;
  let subcategoryId: number;
  let referenceId: number;
  const reference = () => prisma.itemReference.findUniqueOrThrow({ where: { id: referenceId } });

  beforeEach(async () => {
    await resetDb();
    configureCatalog({
      auth: { getPrincipal: async () => REVIEWER },
      org: async () => ({ id: "org-1", name: "Org One" }),
    });
    categoryId = (await prisma.category.create({ data: { name: "Tools", letter: "T" } })).id;
    subcategoryId = (await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId } })).id;
    for (const [i, gtin13] of [DRILL, HAMMER].entries()) {
      await prisma.item.create({ data: { gtin13, name: `Item ${i}`, categoryId, subcategoryId, sequence: i + 1, usageBehavior: "Durable" } });
    }
    referenceId = (await prisma.itemReference.create({
      data: { gtin13: DRILL, partNumber: "P-1", manufacturer: "Acme", createdByUserId: 1, createdByUsername: "Eli Editor", ...EARLIER },
    })).id;
  });

  it("is on a reference whose factor they changed by accepting a challenge", async () => {
    const { id } = await prisma.conversionChallenge.create({
      data: { orgId: "org-2", orgName: "Org Two", localUserId: 3, itemReferenceId: referenceId, currentFactor: 1, proposedFactor: 12, reason: "Box of 12" },
    });
    await accept(write({}, id));
    expect(await reference()).toMatchObject({ conversionFactor: 12, createdByUsername: "Eli Editor", ...BY_REVIEWER });
  });

  it.each([
    ["is on a reference they moved to the proposed item", "use_proposed", HAMMER, BY_REVIEWER],
    ["is not on a reference they left where it was", "keep_existing", DRILL, EARLIER],
  ])("%s", async (_label, resolution, gtin13, editor) => {
    const { id } = await prisma.referenceConflict.create({
      data: { orgId: "org-2", itemReferenceId: referenceId, existingGtin13: DRILL, proposedGtin13: HAMMER, receiptId: "r-1", lineItemId: 1 },
    });
    await resolve(write({ resolution, existingGtin13: DRILL }, id));
    expect(await reference()).toMatchObject({ gtin13, createdByUsername: "Eli Editor", ...editor });
  });

  it("is on an item they created by approving a provisional one", async () => {
    const { id } = await prisma.provisionalItem.create({
      data: {
        orgId: "org-2", orgName: "Org Two", localUserId: 3, provisionalGtin13: "0200000100005", proposedName: "Widget",
        proposedUsageBehavior: "Durable", proposedCategoryId: categoryId, proposedSubcategoryId: subcategoryId,
      },
    });
    await approve(write({}, id));
    expect(await prisma.item.findFirstOrThrow({ where: { name: "Widget" } })).toMatchObject({
      createdByUserId: REVIEWER.id, createdByUsername: REVIEWER.name, ...BY_REVIEWER,
    });
  });
});
