/** The catalog's machines on the lifecycle engine, against Postgres: each status column's enum and default, and each move's log row, refusal and lost race. */
import { apply, applySteps } from "@checkin/lifecycle";
import { beforeEach, expect, it } from "vitest";
import { db, prisma } from "../../db";
import { conflictResolutionMachine } from "../../workflows/conflict-resolution.machine";
import { conversionChallengeMachine } from "../../workflows/conversion-challenge.machine";
import { itemReferenceProposalMachine } from "../../workflows/item-reference-proposal.machine";
import { provisionalProposalMachine } from "../../workflows/provisional-proposal.machine";
import { describeDb, racing, resetDb } from "../helpers/db";

const GTIN = "0011111111116";
const ORG = { orgId: "org-1", orgName: "Org One", localUserId: 1 };
const REVIEWER = 7;
const record = () => ({ orgId: ORG.orgId, note: "why" });

let itemReferenceId: number;

beforeEach(async () => {
  await resetDb();
  if (!process.env.CATALOG_DATABASE_URL) return;
  const { id: categoryId } = await prisma.category.create({ data: { name: "Cat", letter: "N" } });
  const { id: subcategoryId } = await prisma.subcategory.create({ data: { name: "Sub", number: 1, categoryId } });
  await prisma.item.create({ data: { gtin13: GTIN, name: "Item", categoryId, subcategoryId, sequence: 1, usageBehavior: "Durable" } });
  itemReferenceId = (await prisma.itemReference.create({ data: { gtin13: GTIN, partNumber: "P-1" } })).id;
});

const makeProposal = () => prisma.itemReferenceProposal.create({ data: { ...ORG, gtin13: GTIN, partNumber: "P-2" } });
const makeConflict = () =>
  prisma.referenceConflict.create({ data: { orgId: ORG.orgId, itemReferenceId, existingGtin13: GTIN, proposedGtin13: GTIN, receiptId: "r-1", lineItemId: 1 } });
const log = (recordId: number) => prisma.workflowTransitionLog.findMany({ where: { recordId } });

describeDb("each status column's enum", () => {
  it.each([
    { table: "provisional_items", type: "ProvisionalItemStatus", machine: provisionalProposalMachine },
    { table: "item_reference_proposals", type: "ItemReferenceProposalStatus", machine: itemReferenceProposalMachine },
    { table: "conversion_challenges", type: "ConversionChallengeStatus", machine: conversionChallengeMachine },
  ])("$table.status holds exactly its machine's states, and starts where the machine does", async ({ table, type, machine }) => {
    const [{ states }] = await prisma.$queryRawUnsafe<{ states: string[] }[]>(`SELECT enum_range(NULL::"${type}")::text[] AS states`);
    expect([...states].sort()).toEqual([...machine.states].sort());
    const [column] = await prisma.$queryRaw<{ udt_name: string; column_default: string }[]>`
      SELECT udt_name::text, column_default::text FROM information_schema.columns WHERE table_name = ${table} AND column_name = 'status'`;
    expect(column).toEqual({ udt_name: type, column_default: `'${String(machine.create.to)}'::"${type}"` });
  });
});

describeDb("a machine with a status column", () => {
  it("moves a row and logs the states it left and entered, the reviewer and the note", async () => {
    const { id } = await makeProposal();
    expect(await apply(db, itemReferenceProposalMachine, { id }, "reject", { actor: REVIEWER, record })).toEqual({ applied: true, moved: true, from: "pending", to: "rejected" });
    expect((await prisma.itemReferenceProposal.findUniqueOrThrow({ where: { id } })).status).toBe("rejected");
    expect(await log(id)).toMatchObject([
      { workflowType: "item_reference_proposal", orgId: ORG.orgId, fromStatus: "pending", toStatus: "rejected", transitionedByUserId: REVIEWER, note: "why" },
    ]);
  });

  it("refuses a decided row and logs nothing", async () => {
    const { id } = await makeProposal();
    await prisma.itemReferenceProposal.update({ where: { id }, data: { status: "approved" } });
    expect(await apply(db, itemReferenceProposalMachine, { id }, "reject", { actor: REVIEWER, record })).toEqual({ applied: false, at: "approved" });
    expect(await log(id)).toEqual([]);
  });
});

describeDb("the conflict-resolution machine", () => {
  it("answers an open conflict and logs it", async () => {
    const { id } = await makeConflict();
    const moved = await applySteps(db, conflictResolutionMachine, { id }, "useProposed", { actor: REVIEWER, with: { resolvedByUserId: REVIEWER }, record });
    expect(moved).toMatchObject({ applied: true, from: "open", to: "use_proposed" });
    expect(await prisma.referenceConflict.findUniqueOrThrow({ where: { id } })).toMatchObject({ resolvedAt: expect.any(Date), resolution: "use_proposed", resolvedByUserId: REVIEWER });
    expect(await log(id)).toMatchObject([{ workflowType: "reference_conflict", fromStatus: "open", toStatus: "use_proposed", transitionedByUserId: REVIEWER, note: "why" }]);
  });

  it("refuses the reviewer who loses the race, and logs only the winner", async () => {
    const { id } = await makeConflict();
    const answer = (client: object, event: "keepExisting" | "useProposed") => applySteps(client, conflictResolutionMachine, { id }, event, { actor: REVIEWER, record });
    const lost = await racing((tx) => answer(tx, "keepExisting"), () => answer(db, "useProposed"));
    expect(lost).toMatchObject({ status: "fulfilled", value: { applied: false, at: "keep_existing" } });
    expect(await log(id)).toMatchObject([{ toStatus: "keep_existing" }]);
  });
});
