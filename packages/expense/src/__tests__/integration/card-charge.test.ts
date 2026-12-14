/** Card-charge Board seat and Board authorization against the real database. */
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { it, expect } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedLineItem, signAllLines, ORG } from "../helpers/seed";
import { recordBoardAuthorization, signLine, signoffStatus } from "../../services/signoffService";
import { lockExpense, unsignedLines } from "../../lib/signoff-facts";
import { updateExpenseSettings } from "../../services/settingsService";
import { checkAndProcessExpense } from "../../lib/expense-qb-processor";

const FINANCE = principal(3, { isFinance: true });
const BOARD = principal(5, { isBoard: true });

describeDb("card charges", () => {
  // purchaser 1 · owner 2 · finance 3 and 4 · board 5 · 8 in the purchaser's household ·
  // bucket 100 org-level, bucket 200 a program's
  async function signedCard(opts: { receiptTotalCents?: number; unitPriceCents?: number; bucket?: number } = {}) {
    bindPorts({ signoff: directory({ approvers: { 200: [2] }, orgLevel: [100], finance: [3, 4], board: [5], households: [[1, 8]] }) });
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: opts.receiptTotalCents ?? 100 });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000", unitPriceCents: opts.unitPriceCents ?? 100 });
    await seedApproval(id, li, { budgetOwnerId: opts.bucket ?? 100, status: "approved" });
    await signAllLines(id);
    await db.expense.update({ where: { id }, data: { boardAuthorization: null } });
    return id;
  }
  const holds = async (id: string) => [...(await unsignedLines(db, (await db.expense.findUnique({ where: { id } }))!)).values()].flat();
  const events = (id: string) => db.expenseEvent.count({ where: { expenseId: id } });

  it("an Everyday card charge with every seat signed is not held", async () => {
    expect(await holds(await signedCard())).toEqual([]);
  });

  it("a non-Everyday org-level line takes the Board seat until a Board authorization is recorded, then drains", async () => {
    const id = await signedCard({ receiptTotalCents: 50_000 });
    await checkAndProcessExpense(ORG, id);
    expect(await holds(id)).toEqual(["BOARD"]);
    expect((await signoffStatus(id))[0].missing).toEqual(["BOARD"]);
    expect(await events(id)).toBe(0);

    await expect(recordBoardAuthorization(FINANCE, id, "  ")).rejects.toMatchObject({ status: 400 });
    await recordBoardAuthorization(FINANCE, id, "Board minutes 2026-10-01, item 4");

    expect(await events(id)).toBe(1);
    const row = (await db.expense.findUnique({ where: { id } }))!;
    expect([row.boardAuthorization, row.boardAuthorizedByUserId]).toEqual(["Board minutes 2026-10-01, item 4", 3]);
  });

  it("a seat void racing the outbox commit holds the charge until the seat is signed again", async () => {
    const id = await signedCard();
    expect(await holds(id)).toEqual([]);

    // The void holds the expense lock uncommitted while the drain reads no hold.
    let commit!: () => void;
    const gate = new Promise<void>((r) => (commit = r));
    let voided!: (pid: number) => void;
    const held = new Promise<number>((r) => (voided = r));
    const voiding = db.$transaction(async (tx) => {
      await lockExpense(tx, id);
      await tx.expenseLineSignoff.deleteMany({ where: { expenseId: id, seat: "TREASURER" } });
      voided(await backendPid(tx));
      await gate;
    }, { timeout: 20_000 });
    const holderPid = await held;

    const drain = checkAndProcessExpense(ORG, id);
    await waitersBehind(db, holderPid);
    commit();
    await voiding;
    await drain;

    expect(await events(id)).toBe(0);
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("qb_pending");
    expect(await holds(id)).toEqual(["TREASURER"]);
    const [line] = await db.expenseLineItem.findMany({ where: { expenseId: id }, select: { id: true } });
    await db.expenseLineSignoff.create({ data: { expenseId: id, lineItemId: line.id, seat: "TREASURER", signerUserId: 9002 } });
    await checkAndProcessExpense(ORG, id);
    expect(await events(id)).toBe(1);
  });

  it("a seat void queued behind the outbox commit finds the expense already moved on", async () => {
    const id = await signedCard();
    expect(await holds(id)).toEqual([]);

    // The holder lets the commit queue on the expense lock first, then the void behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: (pid: number) => void;
    const held = new Promise<number>((r) => (locked = r));
    const holder = db.$transaction(async (tx) => {
      await lockExpense(tx, id);
      locked(await backendPid(tx));
      await gate;
    }, { timeout: 20_000 });
    const holderPid = await held;

    const drain = checkAndProcessExpense(ORG, id);
    await waitersBehind(db, holderPid, 1);
    const [commit] = await db.$queryRaw<{ query: string }[]>`SELECT query FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
    expect(commit.query).toContain("FOR UPDATE");
    const voiding = db.$transaction(async (tx) => {
      await lockExpense(tx, id);
      return (await tx.expense.findUniqueOrThrow({ where: { id } })).state;
    }, { timeout: 20_000 });
    await waitersBehind(db, holderPid, 2);
    release();
    await holder;
    await drain;

    expect(await voiding).toBe("qb_complete");
    expect(await events(id)).toBe(1);
  });

  it("a non-Everyday line in a program bucket has written authorization: no Board seat", async () => {
    expect(await holds(await signedCard({ receiptTotalCents: 60_000, bucket: 200 }))).toEqual([]);
  });

  it("a Board member without a conflict signing the Board seat clears it, then drains", async () => {
    const id = await signedCard({ receiptTotalCents: 60_000 });
    const [line] = await db.expenseLineItem.findMany({ where: { expenseId: id } });
    await expect(signLine(principal(8, { isBoard: true }), line.id, "BOARD")).rejects.toMatchObject({ status: 403 });
    await signLine(BOARD, line.id, "BOARD");
    expect(await holds(id)).toEqual([]);
    expect(await events(id)).toBe(1);
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).boardAuthorization).toBeNull();
  });

  it("an item over the item limit takes the Board seat", async () => {
    expect(await holds(await signedCard({ receiptTotalCents: 25_001, unitPriceCents: 25_001 }))).toEqual(["BOARD"]);
  });

  it("raising the limits leaves a held charge held and applies to new charges", async () => {
    const held = await signedCard({ receiptTotalCents: 60_000 });
    expect(await holds(held)).toEqual(["BOARD"]);
    const row = (await db.expense.findUnique({ where: { id: held } }))!;
    expect([row.everydayWithinLimits, row.everydayTotalLimitCents, row.everydayItemLimitCents]).toEqual([false, 50_000, 25_000]);

    await updateExpenseSettings(ORG, { everydayTotalLimitCents: 100_000 }, BOARD);
    expect(await holds(held)).toEqual(["BOARD"]);
    expect((await signoffStatus(held))[0].missing).toEqual(["BOARD"]);

    const fresh = await signedCard({ receiptTotalCents: 60_000 });
    expect(await holds(fresh)).toEqual([]);
  });

  it("a FINANCE holder conflicted on the charge cannot record the authorization; another one does", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3, 4], board: [5], households: [[1, 3]] }) });
    const id = await seedExpense({ state: "qb_pending", receiptTotalCents: 60_000 });
    await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await expect(recordBoardAuthorization(FINANCE, id, "Board vote")).rejects.toMatchObject({ status: 403 });
    await recordBoardAuthorization(principal(4, { isFinance: true }), id, "Board vote");
    await expect(recordBoardAuthorization(principal(4, { isFinance: true }), id, "again")).rejects.toMatchObject({ status: 409 });
  });

  it("a Board member records it only when every FINANCE holder is conflicted, raising no flag", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5], households: [[1, 3]] }) });
    const id = await seedExpense({ receiptTotalCents: 60_000 });
    await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await recordBoardAuthorization(principal(5, { isBoard: true }), id, "Board vote");
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "board_authorization_recorded", userId: 5 } })).toBe(1);
  });

  it("a FINANCE holder recording it raises no flag", async () => {
    const id = await signedCard({ receiptTotalCents: 60_000 });
    await recordBoardAuthorization(FINANCE, id, "Board vote");
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
  });

  it("an Everyday card charge, or one whose lines are all in program buckets, under $2,000 takes no Board authorization", async () => {
    await expect(recordBoardAuthorization(FINANCE, await signedCard(), "x")).rejects.toMatchObject({ status: 400 });
    await expect(recordBoardAuthorization(FINANCE, await signedCard({ receiptTotalCents: 60_000, bucket: 200 }), "x")).rejects.toMatchObject({ status: 400 });
  });

  it("a reimbursement under $2,000 takes no Board authorization", async () => {
    bindPorts({ signoff: directory({ finance: [3] }) });
    const id = await seedExpense({ needsReimbursement: true, reimburseePersonId: 1 });
    await expect(recordBoardAuthorization(FINANCE, id, "x")).rejects.toMatchObject({ status: 400 });
  });

  it("a $2,000 card charge in a program bucket takes no Board seat but is held until the Board's approval is recorded", async () => {
    const id = await signedCard({ receiptTotalCents: 200_000, unitPriceCents: 200_000, bucket: 200 });
    await checkAndProcessExpense(ORG, id);
    expect(await holds(id)).toEqual(["BOARD_APPROVAL"]);
    expect(await events(id)).toBe(0);
    await recordBoardAuthorization(FINANCE, id, "FY27 program budget, line 12");
    expect(await holds(id)).toEqual([]);
    expect(await events(id)).toBe(1);
  });

  it("a $2,000 org-level card charge: one recorded approval clears both the Board seat and the hold", async () => {
    const id = await signedCard({ receiptTotalCents: 200_000, unitPriceCents: 200_000 });
    expect(await holds(id)).toEqual(["BOARD", "BOARD_APPROVAL"]);
    const [line] = await db.expenseLineItem.findMany({ where: { expenseId: id } });
    await signLine(BOARD, line.id, "BOARD");
    expect(await holds(id)).toEqual(["BOARD_APPROVAL"]);
    await recordBoardAuthorization(FINANCE, id, "Board minutes 2026-10-01, item 6");
    expect(await holds(id)).toEqual([]);
  });

  it("a $2,000 reimbursement is held until the Board's approval is recorded", async () => {
    bindPorts({ signoff: directory({ approvers: { 200: [2] }, finance: [3], board: [5] }) });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 1, receiptTotalCents: 200_000 });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000", unitPriceCents: 200_000 });
    await seedApproval(id, li, { budgetOwnerId: 200, status: "approved" });
    await signAllLines(id);
    await db.expense.update({ where: { id }, data: { boardAuthorization: null } });
    expect(await holds(id)).toEqual(["BOARD_APPROVAL"]);
    await expect(recordBoardAuthorization(principal(1, { isFinance: true }), id, "x")).rejects.toMatchObject({ status: 403 });
    await recordBoardAuthorization(FINANCE, id, "FY27 program budget, line 4");
    expect(await holds(id)).toEqual([]);
    expect(await events(id)).toBe(1);
  });

  it("the hold follows the Board-review total setting", async () => {
    const id = await signedCard({ bucket: 200, receiptTotalCents: 120_000, unitPriceCents: 20_000 });
    expect(await holds(id)).toEqual([]);
    await updateExpenseSettings(ORG, { boardReviewTotalCents: 100_000 }, FINANCE);
    expect(await holds(id)).toEqual(["BOARD_APPROVAL"]);
  });

  it("a $2,000 reimbursement with no reimbursee yet cannot record the approval", async () => {
    bindPorts({ signoff: directory({ finance: [3] }) });
    const id = await seedExpense({ needsReimbursement: true, receiptTotalCents: 200_000 });
    await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await expect(recordBoardAuthorization(FINANCE, id, "x")).rejects.toMatchObject({ status: 409 });
  });
});
