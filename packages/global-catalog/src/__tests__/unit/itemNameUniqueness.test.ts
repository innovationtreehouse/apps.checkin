import { beforeAll, beforeEach, expect, it } from "vitest";
import { describeDb, racing, resetDb } from "../helpers/db";
import { initDb, prisma } from "../../db";
import { configureCatalog } from "../../runtime";
import * as items from "../../routes/items";
import * as provisionalItems from "../../routes/provisionalItems";
import {
  allocateNextProvisionalGtin,
  approveProvisionalProposal,
  createProvisionalItem,
  mapProvisionalToExisting,
} from "../../services/provisionalGtinService";
import type { CatalogRouteCtx } from "../../contract";

const ORG = { orgId: "org-1", orgName: "Org One", localUserId: 1 };
const G1 = "0011111111116";
const G2 = "0022222222223";

const call = (method: string, body: object, params: Record<string, string> = {}): CatalogRouteCtx => ({
  req: new Request("http://test/catalog", { method, body: JSON.stringify(body) }),
  params,
});

const conflict = { status: "rejected", reason: { status: 409 } };

let categoryId: number;
let subcategoryId: number;

const seedItem = (gtin13: string, name: string, archivedAt: Date | null = null) =>
  prisma.item.create({ data: { gtin13, name, categoryId, subcategoryId, sequence: Number(gtin13.slice(2, 5)), usageBehavior: "Durable", archivedAt } });

const createBody = (name: string) => ({ name, categoryId, subcategoryId, usageBehavior: "Durable" });

const activeNamed = (name: string) => prisma.item.findMany({ where: { name, archivedAt: null } });

async function pendingProposal(proposedName: string) {
  const { gtin13 } = await allocateNextProvisionalGtin();
  return createProvisionalItem({
    ...ORG,
    provisionalGtin13: gtin13,
    proposedName,
    proposedCategoryId: categoryId,
    proposedSubcategoryId: subcategoryId,
    proposedUsageBehavior: "Durable",
  });
}

beforeAll(async () => {
  await initDb();
  configureCatalog({
    auth: { getPrincipal: async () => ({ id: 1, name: "Manager" }) },
    org: async () => ({ id: ORG.orgId, name: ORG.orgName }),
  });
});

beforeEach(async () => {
  await resetDb();
  const cat = await prisma.category.create({ data: { name: "Cat", letter: "N" } });
  const sub = await prisma.subcategory.create({ data: { name: "Sub", number: 1, categoryId: cat.id } });
  categoryId = cat.id;
  subcategoryId = sub.id;
});

describeDb("an item name is never blank", () => {
  it("add refuses a whitespace-only name", async () => {
    await expect(items.create(call("POST", createBody("   ")))).rejects.toMatchObject({ status: 400 });
    expect(await prisma.item.count()).toBe(0);
  });

  it("rename refuses a whitespace-only name", async () => {
    await seedItem(G1, "Widget");
    await expect(items.update(call("PUT", { name: " \t " }, { gtin13: G1 }))).rejects.toMatchObject({ status: 400 });
    expect(await prisma.item.findUnique({ where: { gtin13: G1 } })).toMatchObject({ name: "Widget" });
  });

  it("approve refuses a whitespace-only override name", async () => {
    const proposal = await pendingProposal("Widget");
    await expect(
      provisionalItems.approve(call("POST", { name: "   " }, { id: String(proposal.id) })),
    ).rejects.toMatchObject({ status: 400 });
    expect(await prisma.item.count()).toBe(0);
  });

  it("approve refuses a proposal whose own name is whitespace-only", async () => {
    const proposal = await pendingProposal("   ");
    await expect(approveProvisionalProposal(proposal.id, 1, {})).rejects.toMatchObject({ status: 400 });
    expect(await prisma.item.count()).toBe(0);
    expect(await prisma.provisionalItem.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: "pending" });
  });
});

describeDb("at most one active item carries a name", () => {
  it("two concurrent creates with one name: exactly one succeeds, the other gets 409", async () => {
    const results = await Promise.allSettled([
      items.create(call("POST", createBody("Widget"))),
      items.create(call("POST", createBody("Widget"))),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toMatchObject([{ reason: { status: 409 } }]);
    expect(await activeNamed("Widget")).toHaveLength(1);
  });

  it("a create racing a create with the same name gets a 409", async () => {
    const result = await racing(
      (tx) => tx.item.create({ data: { gtin13: G1, name: "Widget", categoryId, subcategoryId, sequence: 900, usageBehavior: "Durable" } }),
      () => items.create(call("POST", createBody("Widget"))),
    );
    expect(result).toMatchObject(conflict);
    expect(await activeNamed("Widget")).toMatchObject([{ gtin13: G1 }]);
  });

  it("a create racing a rename to the same name gets a 409", async () => {
    await seedItem(G1, "Gadget");
    const result = await racing(
      (tx) => tx.item.update({ where: { gtin13: G1 }, data: { name: "Widget" } }),
      () => items.create(call("POST", createBody("Widget"))),
    );
    expect(result).toMatchObject(conflict);
    expect(await activeNamed("Widget")).toMatchObject([{ gtin13: G1 }]);
  });

  it("a rename racing a create to the same name gets a 409", async () => {
    await seedItem(G1, "Gadget");
    const result = await racing(
      (tx) => tx.item.create({ data: { gtin13: G2, name: "Widget", categoryId, subcategoryId, sequence: 900, usageBehavior: "Durable" } }),
      () => items.update(call("PUT", { name: "Widget" }, { gtin13: G1 })),
    );
    expect(result).toMatchObject(conflict);
    expect(await activeNamed("Widget")).toMatchObject([{ gtin13: G2 }]);
    expect(await prisma.item.findUnique({ where: { gtin13: G1 } })).toMatchObject({ name: "Gadget" });
  });

  it("an approve racing a create with the same name gets a 409", async () => {
    const proposal = await pendingProposal("Widget");
    const result = await racing(
      (tx) => tx.item.create({ data: { gtin13: G1, name: "Widget", categoryId, subcategoryId, sequence: 900, usageBehavior: "Durable" } }),
      () => approveProvisionalProposal(proposal.id, 1, {}),
    );
    expect(result).toMatchObject(conflict);
    expect(await activeNamed("Widget")).toMatchObject([{ gtin13: G1 }]);
    expect(await prisma.provisionalItem.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: "pending" });
  });

  it("an archived item doesn't block an active one's name", async () => {
    await seedItem(G1, "Widget", new Date());
    await items.create(call("POST", createBody("Widget")));
    expect(await activeNamed("Widget")).toHaveLength(1);
    expect(await prisma.item.count({ where: { name: "Widget" } })).toBe(2);
  });
});

describeDb("unarchive keeps active names unique", () => {
  it("is refused while an active item holds the name, and succeeds once the archived item is renamed", async () => {
    await seedItem(G1, "Widget", new Date());
    await seedItem(G2, "Widget");

    await expect(items.unarchive(call("POST", {}, { gtin13: G1 }))).rejects.toMatchObject({ status: 409 });
    expect(await prisma.item.findUnique({ where: { gtin13: G1 } })).toMatchObject({ archivedAt: expect.any(Date) });

    await items.update(call("PUT", { name: "Widget (old)" }, { gtin13: G1 }));
    await items.unarchive(call("POST", {}, { gtin13: G1 }));
    expect(await prisma.item.findUnique({ where: { gtin13: G1 } })).toMatchObject({ name: "Widget (old)", archivedAt: null });
  });

  it("an unarchive racing a create with the same name gets a 409", async () => {
    await seedItem(G1, "Widget", new Date());
    const result = await racing(
      (tx) => tx.item.create({ data: { gtin13: G2, name: "Widget", categoryId, subcategoryId, sequence: 900, usageBehavior: "Durable" } }),
      () => items.unarchive(call("POST", {}, { gtin13: G1 })),
    );
    expect(result).toMatchObject(conflict);
    expect(await activeNamed("Widget")).toMatchObject([{ gtin13: G2 }]);
  });
});

describeDb("mapping a provisional item", () => {
  it("refuses an archived item", async () => {
    await seedItem(G1, "Widget", new Date());
    const proposal = await pendingProposal("Widget");
    await expect(mapProvisionalToExisting(proposal.id, 1, G1)).rejects.toMatchObject({ status: 400 });
    expect(await prisma.provisionalItem.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: "pending", resultGtin13: null });
  });

  it("a map racing an archive of its item is refused", async () => {
    await seedItem(G1, "Widget");
    const proposal = await pendingProposal("Widget");
    const result = await racing(
      (tx) => tx.item.update({ where: { gtin13: G1 }, data: { archivedAt: new Date() } }),
      () => mapProvisionalToExisting(proposal.id, 1, G1),
    );
    expect(result).toMatchObject({ status: "rejected", reason: { status: 400 } });
    expect(await prisma.provisionalItem.findUnique({ where: { id: proposal.id } })).toMatchObject({ status: "pending", resultGtin13: null });
  });

  it("accepts an active item", async () => {
    await seedItem(G1, "Widget");
    const proposal = await pendingProposal("Widget");
    await mapProvisionalToExisting(proposal.id, 1, G1);
    expect(await prisma.provisionalItem.findUnique({ where: { id: proposal.id } })).toMatchObject({ resultGtin13: G1 });
  });
});
