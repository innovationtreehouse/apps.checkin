/** Finance's disbursement, settings and upload routes: what each stores or posts, and who or what each refuses. */
import { beforeEach, expect, it } from "vitest";
import { describeDb } from "../helpers/db";
import { db, getPrisma } from "../../db";
import { disbursements, settings, uploads } from "../../routes";
import { sendDisbursementEvent } from "../../workflows/disbursement.actor";
import { configureTestRuntime, makeAccountMapRule, makeFile, makeHold, makeTransaction, TEST_ORG_ID } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const OTHER_ORG = "00000000-0000-0000-0000-000000000002";
const DISBURSEMENT = "route-disbursement";
let fileId: number;

const call = (body?: unknown, params: Record<string, string> = {}, path = "") => ({
  req: new Request(`http://app.test/api/donations${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  params,
});
const events = () => db.disbursementEvent.findMany({ where: { orgId } });

beforeEach(async () => {
  configureTestRuntime();
  await db.workflowEvent.deleteMany({});
  await db.disbursementEvent.deleteMany({});
  await db.disbursementHold.deleteMany({});
  await getPrisma().disbursementSnapshot.deleteMany({});
  await db.transaction.deleteMany({});
  await db.uploadedFile.deleteMany({});
  await db.accountMap.deleteMany({});
  await db.donationOrgSettings.deleteMany({});
  fileId = (await makeFile(orgId)).id;
});

const assignOwner = () => sendDisbursementEvent(orgId, DISBURSEMENT, { type: "OWNER_ASSIGNED", allReady: true });

describeDb("resubmitting a held disbursement", () => {
  it("posts it once, on the account of the rule finance added, and records who resubmitted", async () => {
    await makeTransaction(orgId, fileId, { disbursementId: DISBURSEMENT, donationAmountCents: 1000, merchantFeeCents: 30 });
    await assignOwner();
    expect(await events()).toEqual([]);
    await makeAccountMapRule(orgId, { donationAccount: "4000-Donations" });

    await disbursements.resubmitHold(call({}, { disbursementId: DISBURSEMENT }));

    const [event] = await events();
    expect(JSON.parse(event.payload).items).toEqual([expect.objectContaining({ type: "donation", amountCents: 970 })]);
    expect(await db.disbursementHold.count({ where: { orgId, status: "PENDING" } })).toBe(0);
    expect(await db.workflowEvent.findMany({ where: { orgId, eventType: "HOLD_RESUBMITTED" } })).toEqual([expect.objectContaining({ actorUserId: 1, actorUsername: "testfinance" })]);

    await expect(disbursements.resubmitHold(call({}, { disbursementId: DISBURSEMENT }))).rejects.toMatchObject({ status: 409 });
    expect(await events()).toHaveLength(1);
  });

  it("stays held, unposted, while no rule covers it", async () => {
    await makeTransaction(orgId, fileId, { disbursementId: DISBURSEMENT });
    await assignOwner();
    await disbursements.resubmitHold(call({}, { disbursementId: DISBURSEMENT }));
    expect(await events()).toEqual([]);
    expect(await db.disbursementHold.count({ where: { orgId, status: "PENDING" } })).toBe(1);
  });

  it("refuses one that is not held, and a blank id, recording nothing", async () => {
    await makeTransaction(orgId, fileId, { disbursementId: DISBURSEMENT });
    await expect(disbursements.resubmitHold(call({}, { disbursementId: DISBURSEMENT }))).rejects.toMatchObject({ status: 409 });
    await expect(disbursements.resubmitHold(call({}, { disbursementId: " " }))).rejects.toMatchObject({ status: 400 });
    expect(await db.workflowEvent.count()).toBe(0);
  });
});

describeDb("the holds finance works from", () => {
  it("lists this org's pending holds with every rule that matched", async () => {
    const gift = await makeTransaction(orgId, fileId, { disbursementId: DISBURSEMENT });
    const rules = [await makeAccountMapRule(orgId, { companyName: "*" }), await makeAccountMapRule(orgId)];
    await assignOwner();
    await makeHold(orgId, gift.id, "answered", { status: "RESOLVED" });
    const elsewhere = await makeTransaction(OTHER_ORG, (await makeFile(OTHER_ORG)).id);
    await makeHold(OTHER_ORG, elsewhere.id, "elsewhere");

    const { DisbursementHold } = (await disbursements.listHolds(call())) as { DisbursementHold: { matchedRows: { id: number }[] }[] };
    expect(DisbursementHold).toEqual([expect.objectContaining({ disbursementId: DISBURSEMENT, reason: "MULTIPLE_MATCHES", transaction: expect.objectContaining({ companyName: "Acme Corp" }) })]);
    expect(DisbursementHold[0].matchedRows.map((r) => r.id).sort()).toEqual(rules.map((r) => r.id).sort());
  });

  it("releases a fees-only row by its hold, and only that kind of hold", async () => {
    await makeAccountMapRule(orgId);
    await makeTransaction(orgId, fileId, { disbursementId: DISBURSEMENT, donationAmountCents: 0, causeSupportFeeCents: 250 });
    await makeTransaction(orgId, fileId, { disbursementId: DISBURSEMENT, donationAmountCents: 1000 });
    const unmatched = await makeTransaction(orgId, fileId, { disbursementId: "unmatched", companyName: "Unknown" });
    const wrongKind = await makeHold(orgId, unmatched.id, "unmatched");
    await assignOwner();
    const hold = await db.disbursementHold.findFirstOrThrow({ where: { orgId, disbursementId: DISBURSEMENT } });

    await expect(disbursements.releaseHold(call({ holdId: "1" }, { disbursementId: DISBURSEMENT }))).rejects.toMatchObject({ status: 400 });
    await expect(disbursements.releaseHold(call({ holdId: wrongKind.id }, { disbursementId: "unmatched" }))).rejects.toMatchObject({ status: 409 });
    expect(await events()).toEqual([]);

    await disbursements.releaseHold(call({ holdId: hold.id }, { disbursementId: DISBURSEMENT }));
    expect((await events()).map((e) => JSON.parse(e.payload).items.map((i: { amountCents: number }) => i.amountCents))).toEqual([[1000]]);
  });
});

describeDb("donation settings route", () => {
  it("lets finance lower the posting limit and only the Board raise it, recording who", async () => {
    const before = (await settings.get(call())) as { DonationOrgSettings: { qbMaxCreatesPerRun: number; qbMatchWindowDays: number } };
    const limit = before.DonationOrgSettings.qbMaxCreatesPerRun;
    const finance = settings.update({ isFinance: true, isBoard: false });

    await expect(finance(call({ qbMaxCreatesPerRun: limit + 1 }))).rejects.toMatchObject({ status: 403 });
    expect(await settings.get(call())).toEqual(before);

    expect(await finance(call({ qbMaxCreatesPerRun: 1 }))).toMatchObject({ DonationOrgSettings: { orgId, qbMaxCreatesPerRun: 1 } });
    expect(await settings.update({ isFinance: false, isBoard: true })(call({ qbMaxCreatesPerRun: 2 }))).toMatchObject({ DonationOrgSettings: { qbMaxCreatesPerRun: 2 } });
    expect(await settings.get(call())).toMatchObject({ DonationOrgSettings: { ...before.DonationOrgSettings, qbMaxCreatesPerRun: 2 } });
    const changes = await db.workflowEvent.findMany({ where: { orgId, eventType: "SETTINGS_UPDATED" }, orderBy: { id: "asc" } });
    expect(changes.map((e) => [e.actorUserId, JSON.parse(e.payload ?? "{}")])).toEqual([
      [1, { before: { qbMaxCreatesPerRun: limit }, after: { qbMaxCreatesPerRun: 1 } }],
      [1, { before: { qbMaxCreatesPerRun: 1 }, after: { qbMaxCreatesPerRun: 2 } }],
    ]);
  });
});

describeDb("a stored upload", () => {
  it("downloads as it was uploaded, only from its own org and only while it is kept", async () => {
    const fileBlob = new Uint8Array(Buffer.from("Company,Amount\nAcme,10.00\n"));
    const other = await makeFile(OTHER_ORG);
    await db.uploadedFile.updateMany({ where: { id: { in: [fileId, other.id] } }, data: { fileBlob } });

    const file = await uploads.download(call(undefined, { id: String(fileId) }));
    expect(file).toMatchObject({ contentType: "text/plain", filename: "test.csv" });
    expect(Buffer.from(file.row.fileBlob as Uint8Array).toString()).toBe("Company,Amount\nAcme,10.00\n");

    await expect(uploads.download(call(undefined, { id: String(other.id) }))).rejects.toMatchObject({ status: 404 });
    await db.uploadedFile.update({ where: { id: fileId }, data: { fileBlob: null } });
    await expect(uploads.download(call(undefined, { id: String(fileId) }))).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a body that is not a form, importing nothing", async () => {
    await expect(uploads.upload(call({ file: "x" }))).rejects.toMatchObject({ status: 400 });
    expect(await db.uploadedFile.count()).toBe(1);
  });
});
