/** The gift routes: list filters, org-scoped detail, and the two owner decisions answered as HTTP. */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db, getPrisma } from "../../db";
import { transactions } from "../../routes";
import { configureTestRuntime, makeFile, makeTransaction, TEST_ORG_ID } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const OTHER_ORG = "00000000-0000-0000-0000-000000000002";

const get = (query = "") => new Request(`http://test/api/donations/transactions${query}`);
const post = (body: unknown) =>
  new Request("http://test/api/donations/transactions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-correlation-id": "corr-tx-1" },
    body: JSON.stringify(body),
  });
const ids = (rows: unknown) => (rows as { id: number }[]).map((r) => r.id).sort((a, b) => a - b);

let fileId: number;

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.disbursementEvent.deleteMany({});
  await db.disbursementHold.deleteMany({});
  await getPrisma().disbursementSnapshot.deleteMany({});
  await db.transactionCommentRule.deleteMany({});
  await db.transaction.deleteMany({});
  await db.uploadedFile.deleteMany({});
  configureTestRuntime();
  fileId = (await makeFile(orgId)).id;
});

describeDb("lists", () => {
  it("filters by assigned, counting an organizational-level gift as assigned", async () => {
    const owned = await makeTransaction(orgId, fileId, { budgetOwnerId: 201 });
    const orgLevel = await makeTransaction(orgId, fileId, { budgetOwnerId: null, isOrganizationalLevel: true });
    const open = await makeTransaction(orgId, fileId, { budgetOwnerId: null });
    await makeTransaction(OTHER_ORG, (await makeFile(OTHER_ORG)).id, { budgetOwnerId: null });

    expect(ids((await transactions.list({ req: get(), params: {} })).Transaction)).toEqual([owned.id, orgLevel.id, open.id]);
    expect(ids((await transactions.list({ req: get("?assigned=true"), params: {} })).Transaction)).toEqual([owned.id, orgLevel.id]);
    expect(ids((await transactions.list({ req: get("?assigned=false"), params: {} })).Transaction)).toEqual([open.id]);
    expect(ids((await transactions.unassigned({ req: get(), params: {} })).Transaction)).toEqual([open.id]);
  });

  it("refuses an assigned filter that is not true or false", async () => {
    await expect(transactions.list({ req: get("?assigned=yes"), params: {} })).rejects.toMatchObject({ status: 400 });
  });
});

describeDb("detail", () => {
  it("returns the caller's org's gift, and 404 for another org's", async () => {
    const mine = await makeTransaction(orgId, fileId);
    const theirs = await makeTransaction(OTHER_ORG, (await makeFile(OTHER_ORG)).id);
    expect((await transactions.detail({ req: get(), params: { id: String(mine.id) } })).Transaction).toMatchObject({ id: mine.id });
    await expect(transactions.detail({ req: get(), params: { id: String(theirs.id) } })).rejects.toMatchObject({ status: 404 });
    await expect(transactions.detail({ req: get(), params: { id: "0" } })).rejects.toMatchObject({ status: 400 });
  });
});

describeDb("assigning an owner", () => {
  it("assigns as the principal and audits OWNER_ASSIGNED without a comment rule", async () => {
    const tx = await makeTransaction(orgId, fileId, { budgetOwnerId: null });
    const out = await transactions.assignOwner({ req: post({ budgetOwnerId: 201 }), params: { id: String(tx.id) } });
    expect(out.Transaction).toMatchObject({ budgetOwnerId: 201 });
    expect(await db.transaction.findUniqueOrThrow({ where: { id: tx.id } })).toMatchObject({ budgetOwnerId: 201, budgetOwnerAssignedByUserId: 1 });
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "OWNER_ASSIGNED" } });
    expect(event).toMatchObject({ entityId: String(tx.id), actorUserId: 1, correlationId: "corr-tx-1" });
    expect(JSON.parse(event.payload ?? "{}")).toMatchObject({ budgetOwnerId: 201, viaCommentRule: false });
    expect(await db.transactionCommentRule.count()).toBe(0);
  });

  it("refuses a missing or non-positive owner with 400 and changes nothing", async () => {
    const tx = await makeTransaction(orgId, fileId, { budgetOwnerId: null });
    await expect(transactions.assignOwner({ req: post({}), params: { id: String(tx.id) } })).rejects.toMatchObject({ status: 400 });
    await expect(transactions.assignOwner({ req: post({ budgetOwnerId: 0 }), params: { id: String(tx.id) } })).rejects.toMatchObject({ status: 400 });
    expect((await db.transaction.findUniqueOrThrow({ where: { id: tx.id } })).budgetOwnerId).toBeNull();
  });

  it("answers an archived owner and an already-owned gift with 400, and another org's gift with 404", async () => {
    const open = await makeTransaction(orgId, fileId, { budgetOwnerId: null });
    const owned = await makeTransaction(orgId, fileId, { budgetOwnerId: 201 });
    const theirs = await makeTransaction(OTHER_ORG, (await makeFile(OTHER_ORG)).id, { budgetOwnerId: null });
    await expect(transactions.assignOwner({ req: post({ budgetOwnerId: 99 }), params: { id: String(open.id) } })).rejects.toMatchObject({ status: 400 });
    await expect(transactions.assignOwner({ req: post({ budgetOwnerId: 202 }), params: { id: String(owned.id) } })).rejects.toMatchObject({ status: 400 });
    await expect(transactions.assignOwner({ req: post({ budgetOwnerId: 202 }), params: { id: String(theirs.id) } })).rejects.toMatchObject({ status: 404 });
    expect((await db.transaction.findUniqueOrThrow({ where: { id: owned.id } })).budgetOwnerId).toBe(201);
    expect((await db.transaction.findUniqueOrThrow({ where: { id: theirs.id } })).budgetOwnerId).toBeNull();
  });
});

describeDb("marking organizational level", () => {
  it("marks an open gift and audits ORG_LEVEL_MARKED as the principal", async () => {
    const tx = await makeTransaction(orgId, fileId, { budgetOwnerId: null });
    const out = await transactions.markOrganizationalLevel({ req: post({}), params: { id: String(tx.id) } });
    expect(out.Transaction).toMatchObject({ isOrganizationalLevel: true });
    const [event] = await db.workflowEvent.findMany({ where: { orgId, eventType: "ORG_LEVEL_MARKED" } });
    expect(event).toMatchObject({ entityId: String(tx.id), actorUserId: 1 });
  });

  it("answers an owned or already-marked gift with 400, and another org's with 404", async () => {
    const owned = await makeTransaction(orgId, fileId, { budgetOwnerId: 201 });
    const marked = await makeTransaction(orgId, fileId, { budgetOwnerId: null, isOrganizationalLevel: true });
    const theirs = await makeTransaction(OTHER_ORG, (await makeFile(OTHER_ORG)).id, { budgetOwnerId: null });
    await expect(transactions.markOrganizationalLevel({ req: post({}), params: { id: String(owned.id) } })).rejects.toMatchObject({ status: 400 });
    await expect(transactions.markOrganizationalLevel({ req: post({}), params: { id: String(marked.id) } })).rejects.toMatchObject({ status: 400 });
    await expect(transactions.markOrganizationalLevel({ req: post({}), params: { id: String(theirs.id) } })).rejects.toMatchObject({ status: 404 });
    expect((await db.transaction.findUniqueOrThrow({ where: { id: theirs.id } })).isOrganizationalLevel).toBe(false);
  });
});
