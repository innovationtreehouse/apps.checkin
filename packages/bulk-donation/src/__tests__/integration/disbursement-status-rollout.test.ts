/**
 * During a rolling deploy the previous release keeps running cycles against the migrated
 * `disbursement_snapshots`. It writes a row only for a held disbursement, deletes it on completion, and
 * types `state` as text. These run the SQL its Prisma client emits, with plain string args and no casts,
 * through the same driver adapter, and hand each disbursement between that release and this one.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { db, getPrisma, type PrismaTransactionClient } from "../../db";
import { disbursementService } from "../../services/disbursementService";
import { runOwnerAssignedCycleTx, sendDisbursementEvent } from "../../workflows/disbursement.actor";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID, configureTestRuntime, makeAccountMapRule, makeEvent, makeFile, makeHold, makeTransaction } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const T = `"public"."disbursement_snapshots"`;
const COLUMNS = ["org_id", "disbursement_id", "state", "context", "version", "updated_at"].map((c) => `${T}."${c}"`).join(", ");
type OldRow = { state: string; context: string; version: number };

const old = {
  read: (id: string) => db.$queryRawUnsafe<OldRow[]>(`SELECT ${COLUMNS} FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."disbursement_id" = $2) LIMIT $3 OFFSET $4`, orgId, id, 1, 0),
  hold: (id: string, state = "on_hold") => db.$queryRawUnsafe<OldRow[]>(
    `INSERT INTO ${T} ("org_id","disbursement_id","state","context","version","updated_at") VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLUMNS}`,
    orgId, id, state, JSON.stringify({ orgId, disbursementId: id }), 0, new Date(),
  ),
  holdFrom: (id: string, version: number) => db.$executeRawUnsafe(
    `UPDATE ${T} SET "state" = $1, "context" = $2, "version" = $3, "updated_at" = $4 WHERE (${T}."org_id" = $5 AND ${T}."disbursement_id" = $6 AND ${T}."version" = $7)`,
    "on_hold", JSON.stringify({ orgId, disbursementId: id }), version + 1, new Date(), orgId, id, version,
  ),
  /** Its completion: the disbursement_events row, then the snapshot's delete. */
  complete: async (id: string) => {
    await makeEvent(orgId, id);
    return db.$queryRawUnsafe<OldRow[]>(`DELETE FROM ${T} WHERE (${T}."org_id" = $1 AND ${T}."disbursement_id" = $2 AND 1=1) RETURNING ${COLUMNS}`, orgId, id);
  },
};

const row = (disbursementId: string) => db.disbursementSnapshot.findFirst({ where: { orgId, disbursementId } });
const completions = (disbursementId: string) => db.disbursementEvent.count({ where: { orgId, disbursementId } });
const ready = (id: string) => sendDisbursementEvent(orgId, id, { type: "OWNER_ASSIGNED", allReady: true });
let fileId: number;

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.disbursementEvent.deleteMany({});
  await db.disbursementHold.deleteMany({});
  await getPrisma().disbursementSnapshot.deleteMany({});
  await db.transaction.deleteMany({});
  await db.uploadedFile.deleteMany({});
  await db.accountMap.deleteMany({});
  fileId = (await makeFile(orgId)).id;
  configureTestRuntime();
});

describeDb("this release after the previous one", () => {
  it("takes a disbursement the previous release completed as completed, with no status row", async () => {
    await makeTransaction(orgId, fileId, { disbursementId: "D" });
    await makeAccountMapRule(orgId);
    await old.hold("D");
    expect(await old.complete("D")).toHaveLength(1);

    await ready("D");
    await sendDisbursementEvent(orgId, "D", { type: "HOLD_RESUBMITTED" });
    await expect(disbursementService.resubmitHold(orgId, "D", {})).rejects.toMatchObject({ status: 409 });

    expect(await completions("D")).toBe(1);
    expect(await row("D")).toBeNull();
    expect(await db.workflowEvent.count()).toBe(0);
  });

  it("gives a disbursement the previous release uploaded its status row when an owner is assigned", async () => {
    const first = await makeTransaction(orgId, fileId, { disbursementId: "D", budgetOwnerId: null });
    const second = await makeTransaction(orgId, fileId, { disbursementId: "D", budgetOwnerId: null });
    await makeAccountMapRule(orgId);
    const assign = async (id: number) => {
      await db.transaction.update({ where: { id }, data: { budgetOwnerId: 1 } });
      await db.$transaction((tx) => runOwnerAssignedCycleTx(tx, orgId, "D"));
    };

    await assign(first.id);
    expect(await row("D")).toMatchObject({ state: "awaiting_ownership", version: 0 });
    await assign(second.id);
    expect(await row("D")).toMatchObject({ state: "completed" });
    expect(await completions("D")).toBe(1);
  });

  it("resubmits and completes a disbursement the previous release put on hold", async () => {
    const gift = await makeTransaction(orgId, fileId, { disbursementId: "D" });
    await makeHold(orgId, gift.id, "D");
    await old.hold("D");
    await disbursementService.resubmitHold(orgId, "D", {});
    expect(await row("D")).toMatchObject({ state: "on_hold", version: 1 });
    await makeAccountMapRule(orgId);
    await disbursementService.resubmitHold(orgId, "D", {});
    expect(await row("D")).toMatchObject({ state: "completed" });
    expect(await completions("D")).toBe(1);
  });
});

describeDb("the previous release after this one", () => {
  it("reads a waiting row as the state it assumes with no row, and holds or completes from it", async () => {
    for (const id of ["held", "done"]) await sendDisbursementEvent(orgId, id, { type: "OWNER_ASSIGNED", allReady: false });
    const [waiting] = await old.read("held");
    expect(waiting).toMatchObject({ state: "awaiting_ownership", version: 0 });
    expect(JSON.parse(waiting.context)).toEqual({ orgId, disbursementId: "held" });

    expect(await old.holdFrom("held", waiting.version + 1)).toBe(0);
    expect(await old.holdFrom("held", waiting.version)).toBe(1);
    expect(await row("held")).toMatchObject({ state: "on_hold", version: 1 });

    expect(await old.complete("done")).toMatchObject([{ state: "awaiting_ownership" }]);
    expect(await row("done")).toBeNull();
  });

  it("meets a completed row only beside the completion proof it checks first", async () => {
    await makeTransaction(orgId, fileId, { disbursementId: "D" });
    await makeAccountMapRule(orgId);
    await ready("D");
    expect(await old.read("D")).toMatchObject([{ state: "completed" }]);
    expect(await completions("D")).toBe(1);
  });

  it("writes on_hold as text, and nothing outside the enum", async () => {
    expect(await old.hold("D")).toMatchObject([{ state: "on_hold" }]);
    await expect(old.hold("E", "processing")).rejects.toThrow();
  });
});

const SQL = readFileSync(join(__dirname, "../../../prisma/migrations/20261231120000_disbursement_state_enum/migration.sql"), "utf8");

/** Puts the column back to text and runs the migration's statements outside its BEGIN/COMMIT, one per call. */
async function migrateFromText(tx: PrismaTransactionClient): Promise<void> {
  await tx.$executeRawUnsafe(`ALTER TABLE ${T} ALTER COLUMN "state" TYPE text USING "state"::text`);
  await tx.$executeRawUnsafe(`DROP TYPE "DisbursementState"`);
  const statements = SQL.replace(/^\s*--.*$/gm, "").split(";").map((s) => s.trim());
  for (const statement of statements.filter((s) => s && s !== "BEGIN" && s !== "COMMIT")) await tx.$executeRawUnsafe(statement);
}

describeDb("the status migration", () => {
  it("gives every disbursement with gifts one row, and leaves a held one as it was", async () => {
    for (const disbursementId of ["held", "waiting", "waiting", "done"]) await makeTransaction(orgId, fileId, { disbursementId });
    await makeTransaction("other-org", (await makeFile("other-org")).id, { disbursementId: "done" });
    const loose = await makeTransaction(orgId, fileId, {});
    await db.transaction.update({ where: { id: loose.id }, data: { disbursementId: null } });
    await makeEvent(orgId, "done");
    await getPrisma().disbursementSnapshot.create({ data: { orgId, disbursementId: "held", state: "on_hold", context: "{}", version: 3 } });
    const held = await row("held");

    const rolledBack = new Error("rolled back");
    const run = db.$transaction(async (tx) => {
      await migrateFromText(tx);
      const after = await tx.disbursementSnapshot.findMany({ orderBy: [{ orgId: "asc" }, { disbursementId: "asc" }] });
      expect(after.map((r) => [r.orgId, r.disbursementId, r.state, r.version])).toEqual([
        [orgId, "done", "completed", 0],
        [orgId, "held", "on_hold", 3],
        [orgId, "waiting", "awaiting_ownership", 0],
        ["other-org", "done", "awaiting_ownership", 0],
      ]);
      expect(after[1]).toEqual(held);
      expect(JSON.parse(after[2].context)).toEqual({ orgId, disbursementId: "waiting" });
      throw rolledBack;
    }, { timeout: 30_000 });
    await expect(run).rejects.toBe(rolledBack);
  });
});
