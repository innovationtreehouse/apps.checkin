import { beforeAll, beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { initDb, prisma } from "../../db";
import { configureCatalog } from "../../runtime";
import { create, unarchive, update } from "../../routes/itemReferences";
import { approveItemReferenceProposal } from "../../services/proposalService";
import { acceptChallenge, submitChallenge } from "../../services/conversionChallengeService";
import { reportConflict, resolveConflict } from "../../services/conflictResolutionService";
import { checkReferences, lookupMany } from "../../services/referenceMatchingService";

const ARCHIVED = "0011111111116";
const ACTIVE = "0022222222223";
const ORG = { orgId: "org-1", orgName: "Org One" };
const PART = { partNumber: "P-1", manufacturer: "Acme" };

const req = (body: object, id?: number) => {
  const params: Record<string, string> = id === undefined ? {} : { id: String(id) };
  return { req: new Request("http://test/refs", { method: "POST", body: JSON.stringify(body) }), params };
};
const setArchived = (gtin13: string, archivedAt: Date | null) => prisma.item.update({ where: { gtin13 }, data: { archivedAt } });
const lookupPart = async () => (await lookupMany("Shop", [{ index: 0, ...PART }]))[0];

beforeAll(async () => {
  await initDb();
  configureCatalog({
    auth: { getPrincipal: async () => ({ id: 1, name: "Reviewer" }) },
    org: async () => ({ id: ORG.orgId, name: ORG.orgName }),
  });
});

let refId: number;

beforeEach(async () => {
  await resetDb();
  const cat = await prisma.category.create({ data: { name: "Cat", letter: "R" } });
  const sub = await prisma.subcategory.create({ data: { name: "Sub", number: 1, categoryId: cat.id } });
  for (const [i, gtin13] of [ARCHIVED, ACTIVE].entries()) {
    await prisma.item.create({ data: { gtin13, name: `Item ${i}`, categoryId: cat.id, subcategoryId: sub.id, sequence: i + 1, usageBehavior: "Durable" } });
  }
  refId = (await prisma.itemReference.create({ data: { gtin13: ARCHIVED, ...PART } })).id;
  await setArchived(ARCHIVED, new Date());
});

describeDb("an archived item's references match no receipt line", () => {
  it("leaves the line unmatched, and matches again once the item is unarchived", async () => {
    expect(await lookupPart()).toMatchObject({ gtin13: null, itemReferenceId: null });
    await setArchived(ARCHIVED, null);
    expect(await lookupPart()).toMatchObject({ gtin13: ARCHIVED, itemReferenceId: refId });
  });

  it("still holds the vendor part key, so another item can't take it", async () => {
    expect((await checkReferences({ ...PART, retailer: "Shop" })).mfr_part).toMatchObject({ exists: true, gtin13: ARCHIVED });
    await expect(create(req({ gtin13: ACTIVE, ...PART }))).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("an archived item's references are view-only", () => {
  it("refuses adding a reference", async () => {
    await expect(create(req({ gtin13: ARCHIVED, partNumber: "P-2", manufacturer: "Acme" }))).rejects.toMatchObject({ status: 409 });
  });

  it("refuses editing a reference", async () => {
    await expect(update(req({ partNumber: "P-2", manufacturer: "Acme" }, refId))).rejects.toMatchObject({ status: 409 });
  });

  it("refuses unarchiving a reference", async () => {
    await prisma.itemReference.update({ where: { id: refId }, data: { archivedAt: new Date() } });
    await expect(unarchive(req({}, refId))).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("approving a proposal for an archived item", () => {
  it("creates the reference archived and supersedes only that item's proposals", async () => {
    await prisma.itemReference.delete({ where: { id: refId } });
    const pending = (gtin13: string, localUserId: number) =>
      prisma.itemReferenceProposal.create({ data: { gtin13, ...ORG, localUserId, ...PART, status: "pending" } });
    const approved = await pending(ARCHIVED, 1);
    const sameItem = await pending(ARCHIVED, 2);
    const otherItem = await pending(ACTIVE, 3);
    await prisma.itemReference.create({ data: { gtin13: ACTIVE, ...PART } });

    await approveItemReferenceProposal(approved.id, 1);

    const created = await prisma.itemReference.findFirstOrThrow({ where: { gtin13: ARCHIVED } });
    expect(created.archivedAt).not.toBeNull();
    const status = async (id: number) => (await prisma.itemReferenceProposal.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(sameItem.id)).toBe("superseded");
    expect(await status(otherItem.id)).toBe("pending");
  });
});

describeDb("resolving a conflict onto an archived item", () => {
  it("refuses use proposed", async () => {
    await setArchived(ARCHIVED, null);
    await setArchived(ACTIVE, new Date());
    const { id } = await reportConflict({
      orgId: ORG.orgId, itemReferenceId: refId, existingGtin13: ARCHIVED, proposedGtin13: ACTIVE, ...PART, receiptId: "r-1", lineItemId: 1,
    });
    await expect(resolveConflict(id, 1, "use_proposed", ARCHIVED)).rejects.toMatchObject({ status: 409 });
    expect((await prisma.itemReference.findUniqueOrThrow({ where: { id: refId } })).gtin13).toBe(ARCHIVED);
    expect((await prisma.referenceConflict.findUniqueOrThrow({ where: { id } })).resolvedAt).toBeNull();
  });
});

describeDb("conversion challenges on an archived item's reference", () => {
  const challenge = { ...ORG, localUserId: 1, proposedFactor: 3, reason: "Sold in 3-packs" };

  it("refuses filing one", async () => {
    await expect(submitChallenge({ ...challenge, itemReferenceId: refId })).rejects.toMatchObject({ status: 409 });
  });

  it("refuses accepting one", async () => {
    await setArchived(ARCHIVED, null);
    const filed = await submitChallenge({ ...challenge, itemReferenceId: refId });
    await setArchived(ARCHIVED, new Date());
    await expect(acceptChallenge(filed.id, 1)).rejects.toMatchObject({ status: 409 });
    expect((await prisma.itemReference.findUniqueOrThrow({ where: { id: refId } })).conversionFactor).toBe(1);
  });
});
