/** The routes a catalog manager reviews submissions through: what each decision stores and tells the submitting org. */
import { beforeAll, beforeEach, expect, it } from "vitest";
import { describeDb, resetDb } from "../helpers/db";
import { initDb, prisma } from "../../db";
import type { Prisma } from "../../generated/prisma/client";
import { configureCatalog } from "../../runtime";
import * as challenges from "../../routes/conversionChallenges";
import * as proposals from "../../routes/proposals";
import * as provisionals from "../../routes/provisionalItems";
import * as conflicts from "../../routes/referenceConflicts";
import type { CatalogRouteCtx } from "../../contract";

const DRILL = "0011111111116";
const HAMMER = "0022222222223";
const PROVISIONAL = "0200000100005";
const UNKNOWN_ID = 999_999;
const REVIEWER = { id: 7, name: "Riley Reviewer" };
const SUBMITTER = { orgId: "org-2", orgName: "Org Two", localUserId: 3 };

const write = (body: object, id?: number): CatalogRouteCtx => ({
  req: new Request("http://test/api/catalog", { method: "POST", body: JSON.stringify(body) }),
  params: id === undefined ? {} : { id: String(id) },
});
const read = (search: string): CatalogRouteCtx => ({ req: new Request(`http://test/api/catalog?${search}`), params: {} });
const REVIEWED = { reviewedByUserId: REVIEWER.id, reviewedAt: expect.any(Date) };

/** The events written so far, each with its payload parsed. */
const events = async () =>
  (await prisma.orgEvent.findMany({ orderBy: { id: "asc" } })).map((e) => ({ orgId: e.orgId, eventType: e.eventType, payload: JSON.parse(e.payload) }));

let categoryId: number;
let subcategoryId: number;
let referenceId: number;

beforeAll(async () => {
  await initDb();
  configureCatalog({
    auth: { getPrincipal: async () => REVIEWER },
    org: async () => ({ id: "org-1", name: "Org One" }),
  });
});

beforeEach(async () => {
  await resetDb();
  categoryId = (await prisma.category.create({ data: { name: "Tools", letter: "T" } })).id;
  subcategoryId = (await prisma.subcategory.create({ data: { name: "Hand", number: 1, categoryId } })).id;
  for (const [i, [gtin13, name]] of [[DRILL, "Drill"], [HAMMER, "Hammer"]].entries()) {
    await prisma.item.create({ data: { gtin13, name, categoryId, subcategoryId, sequence: i + 1, usageBehavior: "Durable" } });
  }
  referenceId = (await prisma.itemReference.create({ data: { gtin13: DRILL, partNumber: "P-1", manufacturer: "Acme" } })).id;
});

describeDb("item-reference proposals", () => {
  const propose = (partNumber: string, proposedAt?: Date) =>
    prisma.itemReferenceProposal.create({ data: { ...SUBMITTER, gtin13: HAMMER, partNumber, retailer: "Yard", proposedAt } });
  const row = (id: number) => prisma.itemReferenceProposal.findUniqueOrThrow({ where: { id } });

  it("lists pending ones oldest first, with the item's name, a page at a time", async () => {
    await propose("newer", new Date("2026-02-01"));
    await propose("older", new Date("2026-01-01"));
    expect((await proposals.list(read(""))).ItemReferenceProposal).toMatchObject([
      { partNumber: "older", item: { name: "Hammer" } },
      { partNumber: "newer" },
    ]);
    expect((await proposals.list(read("limit=1&page=2"))).ItemReferenceProposal).toMatchObject([{ partNumber: "newer" }]);
  });

  it("approving creates the reference under the reviewer's name", async () => {
    const { id } = await propose("P-2");
    await proposals.approve(write({}, id));
    expect(await row(id)).toMatchObject({ status: "approved", ...REVIEWED });
    expect(await prisma.itemReference.findMany({ where: { gtin13: HAMMER } })).toMatchObject([
      { partNumber: "P-2", retailer: "Yard", createdByUserId: REVIEWER.id, createdByUsername: REVIEWER.name },
    ]);
  });

  it("rejecting keeps the reason, creates no reference and tells the submitting org", async () => {
    const { id } = await propose("P-2");
    await proposals.reject(write({ rejectionReason: "Wrong part" }, id));
    expect(await row(id)).toMatchObject({ status: "rejected", rejectionReason: "Wrong part", ...REVIEWED });
    expect(await prisma.itemReference.count({ where: { gtin13: HAMMER } })).toBe(0);
    expect(await events()).toMatchObject([
      { orgId: SUBMITTER.orgId, eventType: "item_reference_proposal_rejected", payload: { proposalId: id, rejectionReason: "Wrong part" } },
    ]);
  });

  it("refuses rejecting without a reason", async () => {
    const { id } = await propose("P-2");
    await expect(proposals.reject(write({}, id))).rejects.toMatchObject({ status: 400 });
    await expect(proposals.reject(write({ rejectionReason: "" }, id))).rejects.toMatchObject({ status: 400 });
    expect((await row(id)).status).toBe("pending");
  });

  it("answers 404 for an unknown proposal", async () => {
    await expect(proposals.approve(write({}, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
    await expect(proposals.reject(write({ rejectionReason: "x" }, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("provisional items", () => {
  const file = (overrides: Partial<Prisma.ProvisionalItemUncheckedCreateInput> = {}) =>
    prisma.provisionalItem.create({
      data: {
        ...SUBMITTER, provisionalGtin13: PROVISIONAL, proposedName: "widget", proposedUsageBehavior: "Durable",
        proposedCategoryId: categoryId, proposedSubcategoryId: subcategoryId, conversionFactor: 6, ...overrides,
      },
    });
  const row = (id: number) => prisma.provisionalItem.findUniqueOrThrow({ where: { id } });

  it("approving with a corrected name returns the new item and maps the provisional to it", async () => {
    const { id } = await file();
    const { Item } = await provisionals.approve(write({ name: " Widget, 6 mm " }, id));

    expect(Item).toMatchObject({ name: "Widget, 6 mm", category: { name: "Tools" }, subcategory: { name: "Hand" } });
    const { gtin13 } = Item as { gtin13: string };
    expect(await row(id)).toMatchObject({ status: "approved", resultGtin13: gtin13, ...REVIEWED });
    expect(await events()).toMatchObject([
      {
        orgId: SUBMITTER.orgId,
        eventType: "provisional_approved",
        payload: { provisionalGtin13: PROVISIONAL, realGtin13: gtin13, name: "Widget, 6 mm", conversionFactor: 6 },
      },
    ]);
  });

  it.each([
    ["an unknown usage behavior", { usageBehavior: "Sometimes" }],
    ["a field it does not know", { gtin13: DRILL }],
  ])("refuses approving with %s, and leaves it pending", async (_label, body) => {
    const { id } = await file();
    await expect(provisionals.approve(write(body, id))).rejects.toMatchObject({ status: 400 });
    expect((await row(id)).status).toBe("pending");
    expect(await prisma.item.count()).toBe(2);
  });

  it("rejecting keeps the reason, creates no item and tells the submitting org", async () => {
    const { id } = await file();
    await provisionals.reject(write({ rejectionReason: "Too specific" }, id));
    expect(await row(id)).toMatchObject({ status: "rejected", rejectionReason: "Too specific", resultGtin13: null, ...REVIEWED });
    expect(await prisma.item.count()).toBe(2);
    expect(await events()).toMatchObject([
      { orgId: SUBMITTER.orgId, eventType: "provisional_rejected", payload: { provisionalGtin13: PROVISIONAL, rejectionReason: "Too specific" } },
    ]);
  });

  it("refuses rejecting without a reason", async () => {
    const { id } = await file();
    await expect(provisionals.reject(write({ rejectionReason: "" }, id))).rejects.toMatchObject({ status: 400 });
    expect((await row(id)).status).toBe("pending");
  });

  it("mapping to an existing item tells the submitting org that item's current factor", async () => {
    await prisma.itemReference.createMany({
      data: [
        { gtin13: HAMMER, partNumber: "A", conversionFactor: 4, conversionVersion: 3 },
        { gtin13: HAMMER, partNumber: "B", conversionFactor: 9, conversionVersion: 2 },
        { gtin13: HAMMER, partNumber: "C", conversionFactor: 12, conversionVersion: 5, archivedAt: new Date() },
      ],
    });
    const { id } = await file();
    await provisionals.mapToExisting(write({ realGtin13: HAMMER }, id));

    expect(await row(id)).toMatchObject({ status: "mapped_to_existing", resultGtin13: HAMMER, ...REVIEWED });
    expect(await prisma.provisionalItemMappingLog.findMany()).toMatchObject([
      { orgId: SUBMITTER.orgId, provisionalGtin13: PROVISIONAL, realGtin13: HAMMER, mappedByUserId: REVIEWER.id, mappingType: "mapped_to_existing" },
    ]);
    expect(await events()).toMatchObject([
      { orgId: SUBMITTER.orgId, eventType: "provisional_mapped_to_existing", payload: { realGtin13: HAMMER, conversionFactor: 4, conversionVersion: 3 } },
    ]);
  });

  it("takes the newest reference's factor when versions tie", async () => {
    await prisma.itemReference.create({ data: { gtin13: HAMMER, partNumber: "A", conversionFactor: 4 } });
    await prisma.itemReference.create({ data: { gtin13: HAMMER, partNumber: "B", conversionFactor: 9 } });
    const { id } = await file();
    await provisionals.mapToExisting(write({ realGtin13: HAMMER }, id));
    expect(await events()).toMatchObject([{ payload: { conversionFactor: 9, conversionVersion: 1 } }]);
  });

  it("answers 404 for an unknown provisional item", async () => {
    await expect(provisionals.approve(write({}, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
    await expect(provisionals.reject(write({ rejectionReason: "x" }, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
    await expect(provisionals.mapToExisting(write({ realGtin13: DRILL }, UNKNOWN_ID))).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("conversion challenges", () => {
  const file = () =>
    prisma.conversionChallenge.create({ data: { ...SUBMITTER, itemReferenceId: referenceId, currentFactor: 1, proposedFactor: 12, reason: "Box of 12" } });
  const row = (id: number) => prisma.conversionChallenge.findUniqueOrThrow({ where: { id } });
  const reference = () => prisma.itemReference.findUniqueOrThrow({ where: { id: referenceId } });

  it("filing one records the caller and the caller's organization", async () => {
    await challenges.create(write({ itemReferenceId: referenceId, proposedFactor: 12, reason: " Box of 12 " }));
    expect(await prisma.conversionChallenge.findMany()).toMatchObject([
      { orgId: "org-1", orgName: "Org One", localUserId: REVIEWER.id, currentFactor: 1, proposedFactor: 12, reason: "Box of 12", status: "pending" },
    ]);
    expect((await reference()).conversionFactor).toBe(1);
  });

  it("refuses one against an unknown reference", async () => {
    await expect(challenges.create(write({ itemReferenceId: UNKNOWN_ID, proposedFactor: 12, reason: "Box of 12" }))).rejects.toMatchObject({ status: 404 });
  });

  it("accepting changes the factor and records who accepted", async () => {
    const { id } = await file();
    await challenges.accept(write({}, id));
    expect(await row(id)).toMatchObject({ status: "accepted", ...REVIEWED });
    expect(await reference()).toMatchObject({ conversionFactor: 12, conversionVersion: 2 });
  });

  it("rejecting keeps the factor", async () => {
    const { id } = await file();
    await challenges.reject(write({}, id));
    expect(await row(id)).toMatchObject({ status: "rejected", ...REVIEWED });
    expect(await reference()).toMatchObject({ conversionFactor: 1, conversionVersion: 1 });
  });

  it("refuses a second decision", async () => {
    const { id } = await file();
    await challenges.reject(write({}, id));
    await expect(challenges.accept(write({}, id))).rejects.toMatchObject({ status: 409 });
    expect((await reference()).conversionFactor).toBe(1);
  });
});

describeDb("reference conflicts", () => {
  const raise = () =>
    prisma.referenceConflict.create({
      data: { orgId: SUBMITTER.orgId, itemReferenceId: referenceId, existingGtin13: DRILL, proposedGtin13: HAMMER, receiptId: "r-1", lineItemId: 1 },
    });
  const row = (id: number) => prisma.referenceConflict.findUniqueOrThrow({ where: { id } });
  const partIsOn = async () => (await prisma.itemReference.findUniqueOrThrow({ where: { id: referenceId } })).gtin13;

  it("choosing the proposed item moves the part and records who decided", async () => {
    const { id } = await raise();
    await conflicts.resolve(write({ resolution: "use_proposed", existingGtin13: DRILL }, id));
    expect(await row(id)).toMatchObject({ resolution: "use_proposed", resolvedByUserId: REVIEWER.id, resolvedAt: expect.any(Date) });
    expect(await partIsOn()).toBe(HAMMER);
  });

  it.each([
    ["an unknown resolution", { resolution: "delete_both", existingGtin13: DRILL }],
    ["no word of which item the reviewer saw", { resolution: "use_proposed" }],
  ])("refuses %s and leaves the conflict open", async (_label, body) => {
    const { id } = await raise();
    await expect(conflicts.resolve(write(body, id))).rejects.toMatchObject({ status: 400 });
    expect((await row(id)).resolvedAt).toBeNull();
    expect(await partIsOn()).toBe(DRILL);
  });
});
