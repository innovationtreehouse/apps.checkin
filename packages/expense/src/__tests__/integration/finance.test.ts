/**
 * Sign-off hold, capital register, flags and QuickBooks match inputs against the real
 * database.
 */
import { beforeEach, describe, it, expect } from "vitest";
import { describeDb, placeIn } from "../helpers/db";
import { db } from "../../db";
import { bindPorts, directory, principal, seedApproval, seedExpense, seedLineItem, signAllLines, seedOrgSettings, ORG, seedSubmitterSeat } from "../helpers/seed";
import { reimburseeOptions, reimburseesNamed, setReimbursee, signLine, signoffStatus } from "../../services/signoffService";
import { checkAndProcessExpense } from "../../lib/expense-qb-processor";
import { checkApprovalAutoTransition } from "../../lib/financial-flow";
import { setDepreciationCycle, seedCapitalAssets, submitCapitalReview } from "../../services/capitalService";
import { registerAssets, type AssetSource } from "../../lib/capital-register";
import { checkOffFlag, listOpenFlags, raiseFlag } from "../../services/flagService";
import { financeQueueRows } from "../../services/financeQueueService";
import { approveLine } from "../../services/approvalService";
import { claimQbTxn, excludeQbTxn, matchExpenseToQb, qbCandidates, qbMatchInputs } from "../../services/qbMatchService";
import { inertQbReader, type QbTxn } from "../../contract";
import { expenses } from "../../routes";

const FINANCE = principal(3, { isFinance: true });
const BOARD = principal(5, { isBoard: true });

// These suites are not about capital review; with it off, no expense stops at that step.
beforeEach(() => seedOrgSettings({ capitalReviewEnabled: false }));

describeDb("sign-off seats", () => {
  async function heldLine(opts: { reimbursement?: boolean } = {}) {
    // submitter 1 · owner 2 · finance 3 and 4 · board 5 · 8 in the submitter's household
    bindPorts({
      signoff: directory({ approvers: { 100: [2] }, finance: [3, 4], board: [5], households: [[1, 8]] }),
    });
    const reimbursement = opts.reimbursement ?? true;
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: reimbursement, reimburseePersonId: reimbursement ? 1 : undefined });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });
    return { id, li };
  }
  const events = (id: string) => db.expenseEvent.count({ where: { expenseId: id } });

  it("holds the expense out of the outbox until the last seat, then drains it", async () => {
    const { id, li } = await heldLine();

    await seedSubmitterSeat(li, 1);
    expect(await events(id)).toBe(0);
    expect((await signoffStatus(id))[0].missing).toEqual(["TREASURER"]);

    await signLine(principal(3, { isFinance: true }), li, "TREASURER");

    expect(await events(id)).toBe(1);
    expect((await db.expense.findFirst({ where: { id } }))!.state).toBe("qb_complete");
    const audit = await db.expenseAuditLog.findMany({ where: { expenseId: id, action: "signoff" }, orderBy: { id: "asc" } });
    expect(audit.map((a) => [a.userId, a.valueAfter])).toEqual([[3, "TREASURER"]]);
  });

  it("refuses the line's approver and a household member of the submitter", async () => {
    const { li } = await heldLine();

    await expect(signLine(principal(2), li, "TREASURER")).rejects.toMatchObject({ status: 403 });
    await expect(signLine(principal(8), li, "TREASURER")).rejects.toMatchObject({ status: 403 });
  });

  it("one household holds one seat on an expense: the approver's spouse is refused the Treasurer seat, a Board member substitutes", async () => {
    // 3 holds FINANCE; 2, the bucket owner, is 3's spouse and approved line a
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5], households: [[1], [2, 3]] }) });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 1 });
    const a = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    const b = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, a, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });
    await seedApproval(id, b, { budgetOwnerId: 100, status: "approved", decidedByUserId: 7 });

    await expect(signLine(FINANCE, a, "TREASURER")).rejects.toMatchObject({ status: 403 });
    await expect(signLine(FINANCE, b, "TREASURER")).rejects.toMatchObject({ status: 403 });
    await signLine(BOARD, a, "TREASURER");
  });

  it("the only FINANCE holder conflicted: a Board member signs as Treasurer, recorded in the audit log and raising no flag", async () => {
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5], households: [[1, 3]] }) });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 1 });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });

    await seedSubmitterSeat(li, 1);
    await expect(signLine(principal(3), li, "TREASURER")).rejects.toMatchObject({ status: 403 });
    expect(await events(id)).toBe(0);

    await signLine(principal(5), li, "TREASURER");
    expect(await events(id)).toBe(1);
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "signoff", userId: 5, valueAfter: "TREASURER" } })).toBe(1);
  });

  it("an org-level card charge whose only FINANCE holder is conflicted: one Board member approves, another signs as Treasurer", async () => {
    bindPorts({ signoff: directory({ orgLevel: [7], finance: [3], board: [5, 6], households: [[1, 3]] }) });
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 7, status: "approved", decidedByUserId: 5 });

    await expect(signLine(principal(3), li, "TREASURER")).rejects.toMatchObject({ status: 403 });
    expect((await signoffStatus(id))[0].blocked).toEqual([]);

    await signLine(principal(6), li, "TREASURER");
    expect(await events(id)).toBe(1);
  });

  it("a card charge with nobody independent left for the Treasurer seat is held, and shows in the Board tab as held", async () => {
    // 5 approved the line and 6 is in 5's household, so no Board member can stand in
    bindPorts({ signoff: directory({ orgLevel: [7], finance: [3], board: [5, 6], households: [[1, 3], [5, 6]] }) });
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 7, status: "approved", decidedByUserId: 5 });

    await expect(signLine(principal(1), li, "SUBMITTER")).rejects.toMatchObject({ status: 403 });
    await expect(signLine(principal(6), li, "TREASURER")).rejects.toMatchObject({ status: 403 });

    expect(await events(id)).toBe(0);
    expect((await signoffStatus(id))[0].blocked).toEqual(["TREASURER"]);
    expect(await db.expenseFlag.count({ where: { expenseId: id } })).toBe(0);
    const board = await financeQueueRows(principal(6, { isBoard: true }), "board");
    expect(board.find((r) => r.expenseId === id)?.reasons.map((x) => x.code)).toContain("SIGNER_HELD");
  });

  it("an org-level line waits in owner approval for a Board member's approval, then needs every seat", async () => {
    // 6 holds both FINANCE and Board
    bindPorts({ signoff: directory({ orgLevel: [7], finance: [3, 6], board: [5, 6] }) });
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true, reimburseePersonId: 1 });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    const approvalId = await seedApproval(id, li, { budgetOwnerId: 7 });
    await checkApprovalAutoTransition(id, { userId: 3 });
    expect((await db.expense.findFirst({ where: { id } }))!.state).toBe("owner_approval");

    // The submitter confirms first; the approval follows.
    await expect(approveLine(principal(5, { isBoard: true }), id, approvalId)).rejects.toMatchObject({ status: 403 });
    await seedSubmitterSeat(li, 1);
    await expect(approveLine(principal(2), id, approvalId)).rejects.toMatchObject({ status: 403 });
    await approveLine(principal(5, { isBoard: true }), id, approvalId);
    expect((await db.expense.findFirst({ where: { id } }))!.state).toBe("qb_pending");

    await expect(signLine(principal(5), li, "TREASURER")).rejects.toMatchObject({ status: 403 });
    expect(await events(id)).toBe(0);

    await signLine(principal(6), li, "TREASURER");
    expect(await events(id)).toBe(1);
  });

  it("a FINANCE holder in the bucket owner's household does not sign as Treasurer; a Board member replaces them", async () => {
    // owner 2 · 3 holds FINANCE and is 2's spouse · treasurer 7 approves · board 5
    bindPorts({ signoff: directory({ approvers: { 100: [2, 7] }, owners: { 100: 2 }, finance: [3], board: [5], households: [[2, 3]] }) });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, reimburseePersonId: 1 });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved", decidedByUserId: 7 });

    await seedSubmitterSeat(li, 1);
    await expect(signLine(principal(3, { isFinance: true }), li, "TREASURER")).rejects.toMatchObject({ status: 403 });

    await signLine(principal(5, { isBoard: true }), li, "TREASURER");
    expect(await events(id)).toBe(1);
  });

  it("FINANCE names a non-member adult as reimbursee; the line then takes a Board seat after the Treasurer", async () => {
    // submitter 1 is a member; 12, named by FINANCE 3, is not · owner 2 approved · finance 3, 4 · board 5
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3, 4], board: [5], nonMembers: [12] }) });
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: true });
    const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });

    await setReimbursee(ORG, id, { personId: 12 }, FINANCE);
    expect((await signoffStatus(id))[0].missing).toEqual(["SUBMITTER", "TREASURER", "BOARD"]);
    await expect(signLine(BOARD, li, "BOARD")).rejects.toMatchObject({ status: 403 });
    await signLine(principal(4, { isFinance: true }), li, "TREASURER");
    await signLine(BOARD, li, "BOARD");
  });

  it("a non-member reimbursement adds a Board seat after the approval and the Treasurer; the rule follows the reimbursee and skips card charges", async () => {
    // submitter 11 is not a member; reimbursee 1 is; owner 2 · finance 3 · board 5
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5], nonMembers: [11, 12] }) });
    const line = async (opts: { needsReimbursement: boolean; reimburseePersonId?: number }) => {
      const id = await seedExpense({ state: "owner_approval", submitterId: 11, ...opts });
      const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
      return { id, li, approvalId: await seedApproval(id, li, { budgetOwnerId: 100 }) };
    };
    const missing = async (id: string) => (await signoffStatus(id))[0].missing;

    const member = await line({ needsReimbursement: true, reimburseePersonId: 1 });
    const card = await line({ needsReimbursement: false });
    expect(await missing(member.id)).toEqual(["SUBMITTER", "TREASURER"]);
    expect(await missing(card.id)).toEqual(["TREASURER"]);

    const nonMember = await line({ needsReimbursement: true, reimburseePersonId: 12 });
    expect(await missing(nonMember.id)).toEqual(["SUBMITTER", "TREASURER", "BOARD"]);
    await expect(signLine(BOARD, nonMember.li, "BOARD")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/not approved yet/) });
    await seedSubmitterSeat(nonMember.li, 12);
    await approveLine(principal(2), nonMember.id, nonMember.approvalId);
    await expect(signLine(BOARD, nonMember.li, "BOARD")).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/after the Treasurer/) });
    await signLine(FINANCE, nonMember.li, "TREASURER");
    await signLine(BOARD, nonMember.li, "BOARD");
    expect(await missing(nonMember.id)).toEqual([]);
  });

  describe("the reimbursee (reimburseePersonId)", () => {
    // submitter 1 · reimbursee 9 · 10 in the reimbursee's household · owner 2 · finance 3 · board 5, 6
    async function reimburseeLine(seat: { approvers?: number[]; finance?: number[]; board?: number[] }, reimburseePersonId?: number) {
      bindPorts({
        signoff: directory({
          approvers: { 100: seat.approvers ?? [2] },
          finance: seat.finance ?? [3],
          board: seat.board ?? [5, 6],
          households: [[9, 10]],
        }),
      });
      const id = await seedExpense({ state: "qb_pending", needsReimbursement: reimburseePersonId !== undefined, reimburseePersonId });
      const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
      await seedApproval(id, li, { budgetOwnerId: 100, status: "approved" });
      return { id, li };
    }

    it("the reimbursee signs no seat from the sign-off route, not even the submitter seat", async () => {
      const { li } = await reimburseeLine({ approvers: [9], finance: [9], board: [9] }, 9);
      await expect(signLine(principal(9), li, "TREASURER")).rejects.toMatchObject({ status: 403 });
      await expect(signLine(principal(9), li, "SUBMITTER")).rejects.toMatchObject({ status: 403, message: "Confirm the receipt to sign this seat" });
    });

    it("a member of the reimbursee's household cannot fill any seat", async () => {
      const { li } = await reimburseeLine({ approvers: [10], finance: [10], board: [10] }, 9);
      for (const seat of ["SUBMITTER", "TREASURER"] as const) {
        await expect(signLine(principal(10), li, seat)).rejects.toMatchObject({ status: 403 });
      }
    });

    it("a card charge has no reimbursee conflict and takes no submitter seat", async () => {
      const { id, li } = await reimburseeLine({ approvers: [9], finance: [3] });
      await db.lineItemOwnerApproval.updateMany({ where: { lineItemId: li }, data: { decidedByUserId: 9 } });
      await signLine(principal(3), li, "TREASURER");
      expect((await signoffStatus(id))[0].missing).toEqual([]);
    });

    // A reimbursement whose reimbursee is unknown: the expense id and its line.
    async function unknownReimbursee(opts: { backfill?: boolean; submitterId?: number } = {}) {
      bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3, 9, 10], board: [5, 6], households: [[9, 10], [1, 11]] }) });
      const id = await seedExpense({ state: "qb_pending", needsReimbursement: true, backfill: opts.backfill, submitterId: opts.submitterId });
      const li = await seedLineItem(id, { partNumber: null, manualQbAccount: "5000" });
      await seedApproval(id, li, { budgetOwnerId: 100, status: "approved" });
      return { id, li };
    }
    const signAll = (id: string, li: number) =>
      db.expenseLineSignoff.createMany({
        data: [["SUBMITTER", 1], ["TREASURER", 3]].map(([seat, signerUserId]) => ({ expenseId: id, lineItemId: li, seat: seat as string, signerUserId: signerUserId as number })),
      });

    it("a reimbursement with no reimbursee is held from the outbox even with every seat signed", async () => {
      const { id, li } = await unknownReimbursee();
      await signAll(id, li);
      await checkAndProcessExpense(ORG, id);
      expect(await events(id)).toBe(0);
    });

    it("nobody signs while the reimbursee is unknown; once FINANCE sets it the line is signable and drains", async () => {
      const { id, li } = await unknownReimbursee();
      await expect(signLine(principal(9, { isFinance: true }), li, "TREASURER")).rejects.toMatchObject({ status: 409 });

      await setReimbursee(ORG, id, { personId: 1 }, FINANCE);

      expect(await financeQueueRows(FINANCE, "expenses")).toEqual([]);
      const audit = await db.expenseAuditLog.findFirst({ where: { expenseId: id, action: "reimbursee_set" } });
      expect(audit).toMatchObject({ userId: 3, fieldChanged: "reimburseePersonId", valueBefore: null, valueAfter: "1" });

      await seedSubmitterSeat(li, 1);
      await signLine(principal(9, { isFinance: true }), li, "TREASURER");
      expect(await events(id)).toBe(1);
    });

    it("no seat is signed before the reimbursee is named, so naming them voids nothing and the seats are signed for the payee", async () => {
      const { id, li } = await unknownReimbursee();
      await expect(signLine(principal(9, { isFinance: true }), li, "TREASURER")).rejects.toMatchObject({ status: 409 });
      await expect(signLine(principal(5, { isBoard: true }), li, "BOARD")).rejects.toMatchObject({ status: 409 });
      expect(await db.expenseLineSignoff.count({ where: { expenseId: id } })).toBe(0);

      await setReimbursee(ORG, id, { personId: 1 }, FINANCE);

      for (const action of ["signoff_voided", "approval_cleared", "submitter_confirmation_voided"]) {
        expect(await db.expenseAuditLog.count({ where: { expenseId: id, action } })).toBe(0);
      }
      expect((await signoffStatus(id))[0].missing).toEqual(["SUBMITTER", "TREASURER"]);

      await seedSubmitterSeat(li, 1);
      await signLine(principal(9, { isFinance: true }), li, "TREASURER");
      expect((await signoffStatus(id))[0].missing).toEqual([]);
    });

    it("only FINANCE sets the reimbursee, never to themself or their own household", async () => {
      const { id } = await unknownReimbursee({ submitterId: 9 });
      await expect(setReimbursee(ORG, id, { personId: 9 }, principal(2))).rejects.toMatchObject({ status: 403 });
      await expect(setReimbursee(ORG, id, { personId: 9 }, principal(9, { isFinance: true }))).rejects.toMatchObject({ status: 403 });
      await expect(setReimbursee(ORG, id, { personId: 9 }, principal(10, { isFinance: true }))).rejects.toMatchObject({ status: 403 });
      await expect(setReimbursee("org-other", id, { personId: 9 }, FINANCE)).rejects.toThrow(/not this org/);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();
    });

    it("the submitter and the submitter's household cannot name the reimbursee; an outside FINANCE holder can", async () => {
      const { id } = await unknownReimbursee();
      await expect(setReimbursee(ORG, id, { personId: 1 }, principal(1, { isFinance: true }))).rejects.toMatchObject({ status: 403 });
      await expect(setReimbursee(ORG, id, { personId: 1 }, principal(11, { isFinance: true }))).rejects.toMatchObject({ status: 403 });
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();

      await setReimbursee(ORG, id, { personId: 1 }, FINANCE);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBe(1);
    });

    it("FINANCE names someone other than the uploader", async () => {
      const { id } = await unknownReimbursee();
      // 7 sits outside every conflicted household.
      await setReimbursee(ORG, id, { personId: 7 }, FINANCE);
      expect((await db.expense.findFirst({ where: { id } }))!).toMatchObject({ submitterId: 1, reimburseePersonId: 7 });
    });

    it("FINANCE searches live adults to name, without anyone in their own household", async () => {
      const { id } = await unknownReimbursee();
      const adults = [{ personId: 7, name: "Ann Ray" }, { personId: 10, name: "Ann Fin" }];
      bindPorts({ signoff: directory({ finance: [3, 9, 10], households: [[9, 10], [1, 11]], adults }) });
      expect(await reimburseeOptions(ORG, id, "an", principal(9, { isFinance: true }))).toEqual([{ personId: 7, name: "Ann Ray" }]);
      expect(await reimburseeOptions(ORG, id, " a ", FINANCE)).toEqual([]);
      expect(await reimburseeOptions(ORG, id, "an", principal(11, { isFinance: true }))).toEqual([]);
      await expect(reimburseeOptions(ORG, id, "an", principal(2))).rejects.toMatchObject({ status: 403 });
    });

    it("FINANCE adds a non-member by name, who becomes the reimbursee", async () => {
      const { id } = await unknownReimbursee();
      const added: string[] = [];
      const addedBy: number[] = [];
      bindPorts({ signoff: directory({ finance: [3], nonMembers: [900], added, addedBy }) });
      await setReimbursee(ORG, id, { newPerson: { name: "  Dana Field " } }, FINANCE);
      expect(added).toEqual(["Dana Field"]);
      expect(addedBy).toEqual([FINANCE.id]);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBe(900);
      expect(await db.expenseAuditLog.findFirst({ where: { expenseId: id, action: "reimbursee_set" } })).toMatchObject({ valueAfter: "900" });
    });

    it("adds nobody when the FINANCE holder is conflicted or the name is blank", async () => {
      const { id } = await unknownReimbursee();
      const added: string[] = [];
      bindPorts({ signoff: directory({ finance: [3, 11], households: [[1, 11]], added }) });
      await expect(setReimbursee(ORG, id, { newPerson: { name: "Dana Field" } }, principal(11, { isFinance: true }))).rejects.toMatchObject({ status: 403 });
      await expect(setReimbursee(ORG, id, { newPerson: { name: "  " } }, FINANCE)).rejects.toMatchObject({ status: 400 });
      expect(added).toEqual([]);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();
    });

    it("adds nobody whose name an adult on file has until FINANCE acknowledges it", async () => {
      const { id } = await unknownReimbursee();
      const added: string[] = [];
      bindPorts({ signoff: directory({ finance: [3], nonMembers: [900], added, adults: [{ personId: 7, name: "Dana Field" }] }) });
      const put = (newPerson: Record<string, unknown>) =>
        expenses.reimbursee({ req: new Request("http://test/api/expense", { method: "PUT", body: JSON.stringify({ newPerson: { isAdult: true, ...newPerson } }) }), params: { id }, principal: FINANCE });

      await expect(put({ name: "dana field" })).rejects.toMatchObject({ status: 409, code: "SAME_NAME_ACKNOWLEDGEMENT_REQUIRED" });
      await expect(put({ name: "dana field", acknowledgeSameName: false })).rejects.toMatchObject({ status: 409 });
      expect(added).toEqual([]);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();

      await put({ name: "dana field", acknowledgeSameName: true });
      expect(added).toEqual(["dana field"]);
    });

    describe("a name whose match can't be picked", () => {
      const DANA = [{ personId: 7, name: "Dana Field" }];
      const add = (id: string, acknowledgeSameName?: boolean) => setReimbursee(ORG, id, { newPerson: { name: "Dana Field", acknowledgeSameName } }, FINANCE);

      it.each([
        { who: "in FINANCE's own household", facts: { households: [[FINANCE.id, 7]] }, words: "in your household" },
        { who: "with no age on file", facts: { ageUnknown: [7] }, words: "can't be picked until their age is recorded" },
      ])("warns about someone $who, offers nobody, and adds once acknowledged", async ({ facts, words }) => {
        const { id } = await unknownReimbursee();
        const added: string[] = [];
        bindPorts({ signoff: directory({ finance: [3], nonMembers: [900], added, adults: DANA, ...facts }) });
        await expect(add(id)).rejects.toMatchObject({ status: 409, code: "SAME_NAME_ACKNOWLEDGEMENT_REQUIRED", message: expect.stringContaining(words) });
        await expect(add(id)).rejects.toMatchObject({ message: expect.not.stringContaining("Pick them") });
        expect(await reimburseesNamed(ORG, id, "Dana Field", FINANCE)).toEqual([]);
        expect(added).toEqual([]);

        await add(id, true);
        expect(added).toEqual(["Dana Field"]);
      });

      it("adds someone with a known child's name without a warning", async () => {
        const { id } = await unknownReimbursee();
        const added: string[] = [];
        bindPorts({ signoff: directory({ finance: [3], nonMembers: [900], added, adults: DANA, minors: [7] }) });
        await add(id);
        expect(added).toEqual(["Dana Field"]);
      });
    });

    it("answers who has a name to FINANCE only, without anyone in their own household", async () => {
      const { id } = await unknownReimbursee();
      const adults = [{ personId: 7, name: "Ann Ray" }, { personId: 10, name: "Ann Ray" }];
      bindPorts({ signoff: directory({ finance: [3, 9, 10], households: [[9, 10]], adults }) });
      expect(await reimburseesNamed(ORG, id, "ann ray", principal(9, { isFinance: true }))).toEqual([{ personId: 7, name: "Ann Ray" }]);
      await expect(reimburseesNamed(ORG, id, "ann ray", principal(2))).rejects.toMatchObject({ status: 403 });
      const req = new Request("http://test/api/expense?sameName=Ann%20Ray");
      expect(await expenses.reimburseePeople({ req, params: { id }, principal: FINANCE })).toEqual({ ExpenseReimburseeView: adults });
    });

    it.each([
      { change: "the reimbursee becomes known", meanwhile: (id: string) => setReimbursee(ORG, id, { personId: 7 }, FINANCE), status: 409, reimburseePersonId: 7 },
      { change: "the expense closes", meanwhile: (id: string) => placeIn(id, "rejected"), status: 400, reimburseePersonId: null },
    ])("keeps the added non-member on file, named by no expense, when $change before the save", async ({ meanwhile, status, reimburseePersonId }) => {
      const { id } = await unknownReimbursee();
      const added: string[] = [];
      const people = directory({ finance: [3], nonMembers: [900], added });
      bindPorts({
        signoff: {
          ...people,
          addNonMemberAdult: async (name, actorId) => {
            const personId = await people.addNonMemberAdult(name, actorId);
            await meanwhile(id);
            return personId;
          },
        },
      });

      await expect(setReimbursee(ORG, id, { newPerson: { name: "Dana Field" } }, FINANCE)).rejects.toMatchObject({ status });

      expect(added).toEqual(["Dana Field"]);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBe(reimburseePersonId);
      expect(await db.expense.count({ where: { reimburseePersonId: 900 } })).toBe(0);
      expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "reimbursee_set", valueAfter: "900" } })).toBe(0);
    });

    it("the route adds nobody unless the adder says the new person is an adult", async () => {
      const { id } = await unknownReimbursee();
      const added: string[] = [];
      bindPorts({ signoff: directory({ finance: [3], nonMembers: [900], added }) });
      const put = (newPerson: Record<string, unknown>) =>
        expenses.reimbursee({ req: new Request("http://test/api/expense", { method: "PUT", body: JSON.stringify({ newPerson }) }), params: { id }, principal: FINANCE });

      await expect(put({ name: "Dana Field", isAdult: false })).rejects.toMatchObject({ status: 400 });
      await expect(put({ name: "Dana Field" })).rejects.toMatchObject({ status: 400 });
      expect(added).toEqual([]);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();

      await put({ name: "Dana Field", isAdult: true });
      expect(added).toEqual(["Dana Field"]);
    });

    it("FINANCE cannot name a minor as reimbursee", async () => {
      const { id } = await unknownReimbursee();
      bindPorts({ signoff: directory({ finance: [3], minors: [7] }) });
      await expect(setReimbursee(ORG, id, { personId: 7 }, FINANCE)).rejects.toMatchObject({ status: 400, message: "Only an adult can be named as reimbursee" });
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();
    });

    it("a FINANCE holder cannot name themself or anyone in their household as reimbursee", async () => {
      const { id } = await unknownReimbursee();
      // 9 and 10 hold FINANCE and share a household.
      await expect(setReimbursee(ORG, id, { personId: 9 }, principal(9, { isFinance: true }))).rejects.toMatchObject({ status: 403 });
      await expect(setReimbursee(ORG, id, { personId: 10 }, principal(9, { isFinance: true }))).rejects.toMatchObject({ status: 403 });
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();
    });

    it("a merged-away person is not named; the record they were merged into is", async () => {
      const { id } = await unknownReimbursee();
      bindPorts({ signoff: directory({ finance: [3], merged: { 1: 12 } }) });
      await expect(setReimbursee(ORG, id, { personId: 1 }, FINANCE)).rejects.toMatchObject({ status: 404 });
      await setReimbursee(ORG, id, { personId: 12 }, FINANCE);
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBe(12);
    });

    it("FINANCE cannot name a reimbursee who is not a Person", async () => {
      const { id } = await unknownReimbursee();
      bindPorts({ signoff: directory({ finance: [3], unknownPeople: [42] }) });
      await expect(setReimbursee(ORG, id, { personId: 42 }, FINANCE)).rejects.toMatchObject({ status: 404 });
      expect((await db.expense.findFirst({ where: { id } }))!.reimburseePersonId).toBeNull();
    });

    it("a reimbursee to name is a finance queue reason while the expense is open, and leaves it once closed", async () => {
      const { id } = await unknownReimbursee();
      expect((await financeQueueRows(FINANCE, "expenses")).map((r) => [r.expenseId, r.reasons.map((x) => x.code)])).toEqual([[id, ["REIMBURSEE_TO_NAME"]]]);
      await placeIn(id, "rejected");
      expect(await financeQueueRows(FINANCE, "expenses")).toEqual([]);
    });

    it("a card charge or a backfilled expense takes no reimbursee", async () => {
      const card = await seedExpense({ state: "qb_pending" });
      await expect(setReimbursee(ORG, card, { personId: 7 }, FINANCE)).rejects.toMatchObject({ status: 400 });
      const { id } = await unknownReimbursee({ backfill: true });
      await expect(setReimbursee(ORG, id, { personId: 7 }, FINANCE)).rejects.toMatchObject({ status: 400 });
    });
  });

  it("an unbound directory fills no seat", async () => {
    const id = await seedExpense({ state: "qb_pending" });
    const li = await seedLineItem(id);
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved" });
    await expect(signLine(principal(3, { isFinance: true }), li, "TREASURER")).rejects.toMatchObject({ status: 403 });
  });
});

describeDb("capital register", () => {
  it("capital review then depreciation mints one ITFA asset per unit, once", async () => {
    await db.capitalAsset.create({ data: { orgId: ORG, assetNumber: "ITFA007", description: "old", seeded: true } });
    const id = await seedExpense({ state: "capital_review" });
    const li = await seedLineItem(id, { quantity: 2, unitPriceCents: 90000, description: "Lathe" });

    await expect(submitCapitalReview(principal(2), id, { lineItems: [{ lineItemId: li, isCapital: true }] })).rejects.toMatchObject({ status: 403 });
    await submitCapitalReview(FINANCE, id, { lineItems: [{ lineItemId: li, isCapital: true }] });
    await setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100 }] });

    const assets = await db.capitalAsset.findMany({ where: { sourceLineItemId: li }, orderBy: { assetNumber: "asc" } });
    expect(assets.map((a) => a.assetNumber)).toEqual(["ITFA008", "ITFA009"]);
    expect((await db.expense.findFirst({ where: { id } }))!.state).toBe("qb_pending");
  });

  it("capital review drops a hand-set account from a line whose capital designation it changes, audited, and keeps the rest", async () => {
    const id = await seedExpense({ state: "capital_review" });
    const flipped = await seedLineItem(id, { manualQbAccount: "5000" });
    const kept = await seedLineItem(id, { manualQbAccount: "6000" });

    await submitCapitalReview(FINANCE, id, { lineItems: [{ lineItemId: flipped, isCapital: true, capitalBudgetOwnerId: 100 }, { lineItemId: kept, isCapital: false }] });

    expect(await db.expenseLineItem.findUniqueOrThrow({ where: { id: flipped } })).toMatchObject({ isCapital: true, manualQbAccount: null });
    expect(await db.expenseLineItem.findUniqueOrThrow({ where: { id: kept } })).toMatchObject({ isCapital: false, manualQbAccount: "6000" });
    const cleared = await db.expenseAuditLog.findMany({ where: { expenseId: id, action: "hold_account_cleared" } });
    expect(cleared).toEqual([expect.objectContaining({ lineItemId: flipped, fieldChanged: "manualQbAccount", valueBefore: "5000", valueAfter: null })]);
  });

  it("capital review and depreciation refuse an archived or unlisted bucket", async () => {
    const id = await seedExpense({ state: "capital_review" });
    const li = await seedLineItem(id);

    await expect(submitCapitalReview(FINANCE, id, { lineItems: [{ lineItemId: li, isCapital: true, capitalBudgetOwnerId: 999 }] })).rejects.toMatchObject({ status: 400 });
    await submitCapitalReview(FINANCE, id, { lineItems: [{ lineItemId: li, isCapital: true, capitalBudgetOwnerId: 100 }] });
    await expect(setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 12345 }] })).rejects.toMatchObject({ status: 400 });
    expect(await db.capitalAsset.count({ where: { sourceLineItemId: li } })).toBe(0);
  });

  const lathe = { costCents: 90000, acquisitionDate: "2026-09-10", depreciationYears: 5, description: "Lathe" };
  async function mint(source: AssetSource, units = 1) {
    return db.$transaction((tx) => registerAssets(tx, { userId: 3 }, ORG, source, Array.from({ length: units }, () => lathe)));
  }
  async function expenseLine() {
    const id = await seedExpense({ state: "set_depreciation_cycle" });
    return { kind: "expense_line" as const, expenseId: id, lineItemId: await seedLineItem(id) };
  }

  it("registering a line again returns the same numbers and audits each asset once", async () => {
    const source = await expenseLine();
    expect(await mint(source, 2)).toEqual(["ITFA001", "ITFA002"]);
    expect(await mint(source, 2)).toEqual(["ITFA001", "ITFA002"]);
    expect(await db.capitalAsset.findMany({ select: { sourceKind: true, unitIndex: true }, orderBy: { unitIndex: "asc" } }))
      .toEqual([{ sourceKind: "expense_line", unitIndex: 0 }, { sourceKind: "expense_line", unitIndex: 1 }]);
    const audit = await db.expenseOrgAuditLog.findMany({ where: { action: "capital_asset_registered" }, orderBy: { id: "asc" } });
    expect(audit.map((a) => a.entityId)).toEqual(["ITFA001", "ITFA002"]);
  });

  it("never issues a number twice: a removed asset's number stays used, and a higher seeded number raises the mark", async () => {
    await mint(await expenseLine());
    await db.capitalAsset.deleteMany();
    expect(await mint(await expenseLine())).toEqual(["ITFA002"]);
    await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA020", description: "Old saw" }]);
    expect(await mint(await expenseLine())).toEqual(["ITFA021"]);
  });

  it("a seed before an org's first mint starts the mark at the seeded number", async () => {
    await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA020", description: "Old saw" }]);
    expect(await db.capitalAssetSequence.findUnique({ where: { orgId: ORG } })).toMatchObject({ highestIssued: 20 });
    expect(await mint(await expenseLine())).toEqual(["ITFA021"]);
  });

  it("a mark behind the register mints past the register's highest number", async () => {
    await db.capitalAssetSequence.create({ data: { orgId: ORG, highestIssued: 5 } });
    await db.capitalAsset.create({ data: { orgId: ORG, assetNumber: "ITFA020", description: "Old saw", seeded: true } });
    expect(await mint(await expenseLine())).toEqual(["ITFA021"]);
  });

  it("after a seed and an org's first mint run together, the next mint still finds a free number", async () => {
    const source = await expenseLine();
    await Promise.all([mint(source, 3), seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA002", description: "Old saw" }])]);
    await expect(mint(await expenseLine())).resolves.toHaveLength(1);
  });

  it("two concurrent mints get different numbers", async () => {
    const [a, b] = await Promise.all([mint(await expenseLine(), 2), mint(await expenseLine(), 2)]);
    expect(new Set([...a, ...b]).size).toBe(4);
  });

  it("the capital steps do not open while the reimbursee is unknown; naming the reimbursee opens them", async () => {
    await db.expenseOrgSettings.updateMany({ where: { orgId: ORG }, data: { capitalReviewEnabled: true } });
    bindPorts({ signoff: directory({ approvers: { 100: [2] }, finance: [3], board: [5] }) });
    const id = await seedExpense({ state: "owner_approval", needsReimbursement: true, receiptTotalCents: 9000 });
    const li = await seedLineItem(id, { unitPriceCents: 9000, totalPriceCents: 9000 });
    await seedApproval(id, li, { budgetOwnerId: 100, status: "approved", decidedByUserId: 2 });

    await checkApprovalAutoTransition(id, { userId: 3 });
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("owner_approval");

    await setReimbursee(ORG, id, { personId: 1 }, FINANCE);
    expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("capital_review");
  });

  it("capital review refuses an expense whose reimbursee is unknown", async () => {
    const id = await seedExpense({ state: "capital_review", needsReimbursement: true });
    const li = await seedLineItem(id);
    await expect(submitCapitalReview(FINANCE, id, { lineItems: [{ lineItemId: li, isCapital: true, capitalBudgetOwnerId: 100 }] })).rejects.toMatchObject({ status: 409 });
  });

  it("a purchased asset is registered at its share of what its line books at", async () => {
    const id = await seedExpense({ state: "set_depreciation_cycle", taxCents: 8_001, shippingCents: 5_000, discountCents: 10_000 });
    const li = await seedLineItem(id, { quantity: 2, unitPriceCents: 50_000, totalPriceCents: 100_000, isCapital: true, description: "Table" });
    await setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100 }] });
    const assets = await db.capitalAsset.findMany({ where: { sourceLineItemId: li }, orderBy: { unitIndex: "asc" } });
    expect(assets.map((a) => a.costCents)).toEqual([51_501, 51_500]);
  });

  describe("a backfilled expense", () => {
    async function backfilled(quantity = 2) {
      await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA005", description: "Lathe" }, { assetNumber: "ITFA006", description: "Lathe" }]);
      const id = await seedExpense({ state: "set_depreciation_cycle", backfill: true });
      const li = await seedLineItem(id, { quantity, isCapital: true, description: "Lathe" });
      return { id, li };
    }

    it("links each unit to its seeded asset and mints nothing", async () => {
      const { id, li } = await backfilled();
      await setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100, seededAssetNumbers: ["itfa5", "ITFA006"] }] });
      expect(await db.capitalAsset.findMany({ select: { assetNumber: true, sourceKind: true, sourceLineItemId: true, unitIndex: true, seeded: true }, orderBy: { assetNumber: "asc" } })).toEqual([
        { assetNumber: "ITFA005", sourceKind: "expense_line", sourceLineItemId: li, unitIndex: 0, seeded: true },
        { assetNumber: "ITFA006", sourceKind: "expense_line", sourceLineItemId: li, unitIndex: 1, seeded: true },
      ]);
      expect(await db.expenseOrgAuditLog.count({ where: { action: "capital_asset_linked" } })).toBe(2);
      expect(await db.expenseOrgAuditLog.count({ where: { action: "capital_asset_registered" } })).toBe(0);
    });

    it("refuses without a seeded number for every unit, or with a number that is not seeded", async () => {
      const { id, li } = await backfilled();
      await expect(setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100 }] })).rejects.toMatchObject({ status: 400 });
      await expect(setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100, seededAssetNumbers: ["ITFA005"] }] })).rejects.toMatchObject({ status: 400 });
      await expect(setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100, seededAssetNumbers: ["ITFA005", "ITFA009"] }] })).rejects.toMatchObject({ status: 400 });
      expect(await db.capitalAsset.count({ where: { sourceKind: { not: null } } })).toBe(0);
      expect((await db.expense.findUniqueOrThrow({ where: { id } })).state).toBe("set_depreciation_cycle");
    });

    it("refuses a seeded asset already linked to another line", async () => {
      const first = await backfilled(1);
      await setDepreciationCycle(FINANCE, first.id, { items: [{ lineItemId: first.li, depreciationYears: 5, budgetOwnerId: 100, seededAssetNumbers: ["ITFA005"] }] });
      const id = await seedExpense({ state: "set_depreciation_cycle", backfill: true });
      const li = await seedLineItem(id, { quantity: 1, isCapital: true });
      await expect(setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100, seededAssetNumbers: ["ITFA005"] }] })).rejects.toMatchObject({ status: 409 });
    });

    it("an expense that is not backfilled takes no seeded numbers", async () => {
      await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA005", description: "Lathe" }]);
      const id = await seedExpense({ state: "set_depreciation_cycle" });
      const li = await seedLineItem(id, { quantity: 1, isCapital: true });
      await expect(setDepreciationCycle(FINANCE, id, { items: [{ lineItemId: li, depreciationYears: 5, budgetOwnerId: 100, seededAssetNumbers: ["ITFA005"] }] })).rejects.toMatchObject({ status: 400 });
    });
  });

  it("seeding is idempotent per asset number and canonicalizes it", async () => {
    const rows = [{ assetNumber: "itfa3", description: "Saw" }, { assetNumber: "BAD", description: "x" }];
    expect(await seedCapitalAssets(FINANCE, rows)).toMatchObject({ created: 1, skipped: 0, errors: 1 });
    expect(await seedCapitalAssets(FINANCE, rows)).toMatchObject({ created: 0, skipped: 1, errors: 1 });
    expect(await db.capitalAsset.findMany({ select: { assetNumber: true } })).toEqual([{ assetNumber: "ITFA003" }]);
  });

  it("a number seeded at two widths is one asset, stored with three digits, and the next mint follows it", async () => {
    expect(await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA002", description: "Saw" }, { assetNumber: "ITFA02", description: "Saw" }]))
      .toMatchObject({ created: 1, skipped: 1, errors: 0, results: [{ assetNumber: "ITFA002" }, { assetNumber: "ITFA002" }] });
    expect(await db.capitalAsset.findMany({ select: { assetNumber: true } })).toEqual([{ assetNumber: "ITFA002" }]);
    await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA022", description: "Drill" }]);
    expect(await mint(await expenseLine())).toEqual(["ITFA023"]);
  });

  it("a seed refuses a number the app already minted, naming it, and leaves the minted asset alone", async () => {
    expect(await mint(await expenseLine())).toEqual(["ITFA001"]);
    const result = await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA001", description: "Old saw" }, { assetNumber: "ITFA002", description: "Old drill" }]);
    expect(result).toMatchObject({ created: 1, skipped: 0, errors: 1 });
    expect(result.results[0]).toMatchObject({ assetNumber: "ITFA001", status: "error", error: expect.stringContaining("ITFA001 was already issued") });
    expect(await db.capitalAsset.findMany({ select: { assetNumber: true, seeded: true }, orderBy: { assetNumber: "asc" } }))
      .toEqual([{ assetNumber: "ITFA001", seeded: false }, { assetNumber: "ITFA002", seeded: true }]);
    expect(await db.expenseOrgAuditLog.count({ where: { action: "seeded" } })).toBe(1);
  });

  it("a seed refuses a seeded number given different details, and skips an exact repeat", async () => {
    await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA004", description: "Lathe", costCents: 100 }]);
    expect(await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA4", description: "Lathe", costCents: 100 }])).toMatchObject({ created: 0, skipped: 1, errors: 0 });
    const result = await seedCapitalAssets(FINANCE, [{ assetNumber: "ITFA004", description: "Drill press" }]);
    expect(result.results).toEqual([{ assetNumber: "ITFA004", status: "error", error: expect.stringContaining("ITFA004 was already issued") }]);
    expect(await db.capitalAsset.findMany({ select: { description: true, costCents: true } })).toEqual([{ description: "Lathe", costCents: 100 }]);
  });
});

describeDb("flags", () => {
  it("a review is checked off by FINANCE, once, with an audit row; a retired kind is refused", async () => {
    const id = await seedExpense();
    await raiseFlag(id, "QB_DUPLICATE_TO_VOID", "needs voiding");
    await raiseFlag(id, "QB_DUPLICATE_TO_VOID");
    const [flag] = await listOpenFlags(FINANCE);
    expect(await listOpenFlags(BOARD)).toEqual([]);

    await expect(checkOffFlag(BOARD, flag.id, "seen", flag)).rejects.toMatchObject({ status: 403 });
    await checkOffFlag(FINANCE, flag.id, "voided Bill 41 on 10/20", flag);

    expect(await listOpenFlags(FINANCE)).toEqual([]);
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "flag_checked_off", userId: 3 } })).toBe(1);

    const old = await db.expenseFlag.create({ data: { orgId: ORG, expenseId: id, kind: "THRESHOLD_CROSSED", audience: "BOARD" } });
    expect(await listOpenFlags(BOARD)).toEqual([]);
    await expect(checkOffFlag(BOARD, old.id, "seen", old)).rejects.toMatchObject({ status: 409 });
  });
});

describeDb("QuickBooks match inputs", () => {
  it("skips claimed and excluded ids", async () => {
    const early = await seedExpense();
    const late = await seedExpense();
    await db.expense.update({ where: { id: early }, data: { receiptDate: "2026-03-01" } });
    await db.expense.update({ where: { id: late }, data: { receiptDate: "2026-04-01" } });
    const a = await seedLineItem(early);
    const b = await seedLineItem(late);
    await db.expenseLineItem.update({ where: { id: a }, data: { qbMatchState: "MATCHED", qbTxnId: "qb-1" } });
    await db.expenseLineItem.update({ where: { id: b }, data: { qbMatchState: "CREATED", qbTxnId: "qb-2" } });
    await db.expenseQbClaim.createMany({
      data: [
        { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "qb-1" },
        { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "qb-2" },
        { orgId: ORG, qbTxnEntity: "Bill", qbTxnId: "qb-3" },
      ],
    });

    await excludeQbTxn(FINANCE, "Purchase", "qb-9", "hand-booked, no receipt");
    await expect(excludeQbTxn(FINANCE, "Purchase", "qb-9", "again")).rejects.toMatchObject({ status: 409 });

    expect((await qbMatchInputs("Purchase")).skipIds.sort()).toEqual(["qb-1", "qb-2", "qb-9"]);
    expect((await qbMatchInputs("Bill")).skipIds.sort()).toEqual(["qb-3"]);
  });

  it("excluding Bill N leaves Purchase N a candidate", async () => {
    await excludeQbTxn(FINANCE, "Bill", "qb-5", "hand-booked bill");
    expect((await qbMatchInputs("Bill")).skipIds).toEqual(["qb-5"]);
    expect((await qbMatchInputs("Purchase")).skipIds).toEqual([]);
    await excludeQbTxn(FINANCE, "Purchase", "qb-5", "hand-booked purchase");
    expect((await qbMatchInputs("Purchase")).skipIds).toEqual(["qb-5"]);
  });

  it("with nothing claimed or excluded there is nothing to skip", async () => {
    expect(await qbMatchInputs("Purchase")).toEqual({ skipIds: [] });
  });

  it("a QuickBooks entry is claimed by one line at most", async () => {
    const id = await seedExpense();
    const a = await seedLineItem(id);
    const b = await seedLineItem(id);
    await db.expenseLineItem.update({ where: { id: a }, data: { qbTxnEntity: "Purchase", qbTxnId: "qb-1" } });
    await expect(db.expenseLineItem.update({ where: { id: b }, data: { qbTxnEntity: "Purchase", qbTxnId: "qb-1" } })).rejects.toThrow();
  });

  it("a Bill and a Purchase sharing an id are each linked to their own line", async () => {
    const id = await seedExpense();
    const a = await seedLineItem(id);
    const b = await seedLineItem(id);
    await db.$transaction(async (tx) => {
      expect(await claimQbTxn(tx, ORG, "Bill", "qb-8")).toBe(true);
      await tx.expenseLineItem.update({ where: { id: a }, data: { qbMatchState: "MATCHED", qbTxnEntity: "Bill", qbTxnId: "qb-8" } });
    });
    await db.$transaction(async (tx) => {
      expect(await claimQbTxn(tx, ORG, "Purchase", "qb-8")).toBe(true);
      await tx.expenseLineItem.update({ where: { id: b }, data: { qbMatchState: "MATCHED", qbTxnEntity: "Purchase", qbTxnId: "qb-8" } });
    });
    const linked = await db.expenseLineItem.findMany({ where: { qbTxnId: "qb-8" }, select: { id: true, qbTxnEntity: true }, orderBy: { id: "asc" } });
    expect(linked).toEqual([{ id: a, qbTxnEntity: "Bill" }, { id: b, qbTxnEntity: "Purchase" }]);
  });

  it("two concurrent claims of one entry: exactly one wins", async () => {
    const claim = () => db.$transaction((tx) => claimQbTxn(tx, ORG, "Purchase", "qb-7"));
    expect((await Promise.all([claim(), claim()])).sort()).toEqual([false, true]);
    expect(await db.expenseQbClaim.count({ where: { orgId: ORG, qbTxnId: "qb-7" } })).toBe(1);
  });
});

describeDb("QuickBooks match", () => {
  type Entry = string | (Partial<QbTxn> & { id: string });
  const txn = (e: Entry): QbTxn => ({
    txnDate: "2026-05-02",
    totalCents: 100,
    accountRef: "card-1",
    vendorRef: "vendor-1",
    ...(typeof e === "string" ? { id: e } : e),
  });

  /**
   * An expense of one 100-cent line dated 2026-05-01: a card charge, or a reimbursement owed to person 1.
   * QuickBooks holds the given Purchases and Bills; the card account is card-1 and person 1's
   * vendor is vendor-1 unless `refs` is false. The reader ignores the window, so the service's
   * own date check is what is tested.
   */
  async function qbExpense(
    qb: { purchases?: Entry[]; bills?: Entry[] },
    opts: { signed?: boolean; reimbursement?: boolean; refs?: boolean; nonMembers?: number[] } = {},
  ) {
    bindPorts({
      signoff: directory({ finance: [3], board: [5], nonMembers: opts.nonMembers }),
      quickbooks: {
        reader: {
          ...inertQbReader,
          purchasesBetween: async () => (qb.purchases ?? []).map(txn),
          billsBetween: async () => (qb.bills ?? []).map(txn),
          billPaymentsBetween: async () => [],
        },
        ...(opts.refs !== false && {
          refs: { paymentAccountId: async () => "card-1", vendorIdFor: async (id: number) => (id === 1 ? "vendor-1" : null) },
        }),
      },
    });
    const reimbursement = opts.reimbursement ?? false;
    const id = await seedExpense({ state: "qb_pending", needsReimbursement: reimbursement, reimburseePersonId: reimbursement ? 1 : undefined });
    await db.expense.update({ where: { id }, data: { receiptDate: "2026-05-01" } });
    await seedLineItem(id);
    if (opts.signed ?? true) await signAllLines(id);
    return id;
  }
  const linked = (id: string) => db.expense.findUnique({ where: { id }, select: { qbTxnId: true, qbTxnEntity: true } });

  it("links a signed expense to one of its own candidates and records the entity type", async () => {
    const id = await qbExpense({ purchases: ["42"] });
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await linked(id)).toEqual({ qbTxnId: "42", qbTxnEntity: "Purchase" });
  });

  it("matches a closed expense whose reimbursee's membership lapsed after close, with no Board seat", async () => {
    const id = await qbExpense({ bills: ["42"] }, { reimbursement: true, nonMembers: [1] });
    await db.expenseLineSignoff.deleteMany({ where: { expenseId: id, seat: "BOARD" } });

    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect((await linked(id))?.qbTxnId).toBeNull();

    await placeIn(id, "qb_complete");
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await linked(id)).toEqual({ qbTxnId: "42", qbTxnEntity: "Bill" });
  });

  it("checks off the expense's open held-post review once it is linked", async () => {
    const id = await qbExpense({ purchases: ["42"] });
    await db.expenseFlag.create({ data: { orgId: ORG, expenseId: id, kind: "QB_POST_HELD", audience: "FINANCE", detail: "closed but not posted" } });
    await matchExpenseToQb(FINANCE, id, "42");
    expect((await db.expenseFlag.findFirstOrThrow({ where: { expenseId: id, kind: "QB_POST_HELD" } })).checkedOffAt).not.toBeNull();
  });

  it("stores the baseline from the candidate it matched", async () => {
    const id = await qbExpense({ purchases: ["42"] });
    await matchExpenseToQb(FINANCE, id, "42");
    const { qbMatchBaseline } = await db.expense.findUniqueOrThrow({ where: { id } });
    expect(JSON.parse(qbMatchBaseline ?? "null")).toEqual({ amountCents: 100, vendorId: null, txnDate: "2026-05-02" });
  });

  it("records the expense's claim, so the entry is never offered again", async () => {
    const id = await qbExpense({ purchases: ["42"] });
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await db.expenseQbClaim.count({ where: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "42" } })).toBe(1);
    const other = await qbExpense({ purchases: ["42"] });
    expect(await qbCandidates(FINANCE, other)).toEqual([]);
  });

  it("never offers or links an entry another expense already holds", async () => {
    const holder = await seedExpense({ state: "qb_complete" });
    await db.expense.update({ where: { id: holder }, data: { qbMatchState: "CREATED", qbTxnId: "42", qbTxnEntity: "Purchase" } });
    await db.expenseQbClaim.create({ data: { orgId: ORG, qbTxnEntity: "Purchase", qbTxnId: "42" } });
    const id = await qbExpense({ purchases: ["42"] });
    expect(await qbCandidates(FINANCE, id)).toEqual([]);
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("a Bill claim with the same id does not block a Purchase", async () => {
    await db.expenseQbClaim.create({ data: { orgId: ORG, qbTxnEntity: "Bill", qbTxnId: "42" } });
    const id = await qbExpense({ purchases: ["42"] });
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await linked(id)).toEqual({ qbTxnId: "42", qbTxnEntity: "Purchase" });
  });

  it("two concurrent expense matches on one entry: exactly one wins", async () => {
    const a = await qbExpense({ purchases: ["42"] });
    const b = await qbExpense({ purchases: ["42"] });
    const results = await Promise.allSettled([matchExpenseToQb(FINANCE, a, "42"), matchExpenseToQb(FINANCE, b, "42")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.expenseQbClaim.count({ where: { orgId: ORG, qbTxnId: "42" } })).toBe(1);
  });

  it("refuses an id that is not among the expense's candidates", async () => {
    const id = await qbExpense({ purchases: ["42"] });
    await expect(matchExpenseToQb(FINANCE, id, "999")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("refuses an expense with a line missing a sign-off", async () => {
    const id = await qbExpense({ purchases: ["42"] }, { signed: false });
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("refuses an expense whose tax waits on finance, and matches once finance approves the tax", async () => {
    const id = await qbExpense({ purchases: [{ id: "42", totalCents: 200 }] });
    await db.expense.update({ where: { id }, data: { taxCents: 100 } });

    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });

    await db.expenseTaxApproval.create({ data: { expenseId: id, taxCents: 100, approvedByUserId: 3 } });
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await linked(id)).toEqual({ qbTxnId: "42", qbTxnEntity: "Purchase" });
  });

  it("refuses the same id under another entity type", async () => {
    const id = await qbExpense({ bills: ["42"] });
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("refuses an entry whose amount is off by a cent", async () => {
    const id = await qbExpense({ purchases: [{ id: "42", totalCents: 101 }] });
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("refuses an entry dated a day outside the match window", async () => {
    const id = await qbExpense({ purchases: [{ id: "42", txnDate: "2026-05-09" }, { id: "43", txnDate: "2026-04-23" }] });
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    await expect(matchExpenseToQb(FINANCE, id, "43")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("accepts an entry dated at the edge of the window", async () => {
    const id = await qbExpense({ purchases: [{ id: "42", txnDate: "2026-05-08" }] });
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await linked(id)).toEqual({ qbTxnId: "42", qbTxnEntity: "Purchase" });
  });

  it("refuses a Purchase booked against another payment account", async () => {
    const id = await qbExpense({ purchases: [{ id: "42", accountRef: "card-2" }] });
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("links a reimbursement to a Bill for the reimbursee's vendor, never another vendor's", async () => {
    const id = await qbExpense({ bills: ["42", { id: "43", vendorRef: "vendor-2" }] }, { reimbursement: true });
    await expect(matchExpenseToQb(FINANCE, id, "43")).rejects.toMatchObject({ status: 409 });
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await linked(id)).toEqual({ qbTxnId: "42", qbTxnEntity: "Bill" });
  });

  it("matches nothing while the host has not bound the QuickBooks refs", async () => {
    const id = await qbExpense({ purchases: ["42"] }, { refs: false });
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject({ status: 409 });
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("matches an unprocessed expense on its tax, shipping and discount, with no line allocations yet", async () => {
    const id = await qbExpense({ purchases: [{ id: "42", totalCents: 150 }, { id: "43", totalCents: 160 }] }, { signed: false });
    await placeIn(id, "qb_on_hold", { taxCents: 15, discountCents: 5 });
    await seedLineItem(id, { totalPriceCents: 50 });
    await signAllLines(id);
    await db.expenseTaxApproval.create({ data: { expenseId: id, taxCents: 15, approvedByUserId: 3 } });
    expect(await db.expenseLineItem.count({ where: { expenseId: id, allocatedTaxCents: { not: null } } })).toBe(0);
    expect((await qbCandidates(FINANCE, id)).map((t) => t.id)).toEqual(["43"]);
    await matchExpenseToQb(FINANCE, id, "43");
    expect(await linked(id)).toEqual({ qbTxnId: "43", qbTxnEntity: "Purchase" });
  });

  it("finance resolves an expense the poster left AMBIGUOUS", async () => {
    const id = await qbExpense({ purchases: ["42"] });
    await db.expense.update({ where: { id }, data: { qbMatchState: "AMBIGUOUS" } });
    await matchExpenseToQb(FINANCE, id, "42");
    expect(await db.expense.findUnique({ where: { id }, select: { qbMatchState: true, qbTxnId: true } })).toEqual({ qbMatchState: "MATCHED", qbTxnId: "42" });
    expect(await db.expenseAuditLog.count({ where: { expenseId: id, action: "qb_matched" } })).toBe(1);
  });

  it("refuses an expense already in QuickBooks, a backfill, or one held back as test data", async () => {
    const created = await qbExpense({ purchases: ["42"] });
    await db.expense.update({ where: { id: created }, data: { qbMatchState: "CREATED", qbTxnId: "7", qbTxnEntity: "Purchase" } });
    await expect(matchExpenseToQb(FINANCE, created, "42")).rejects.toMatchObject({ status: 409 });
    const backfill = await qbExpense({ purchases: ["42"] });
    await db.expense.update({ where: { id: backfill }, data: { backfill: true } });
    await expect(matchExpenseToQb(FINANCE, backfill, "42")).rejects.toMatchObject({ status: 409 });
    const testData = await qbExpense({ purchases: ["42"] });
    await db.expense.update({ where: { id: testData }, data: { qbMatchState: "NOT_TEST_DATA" } });
    await expect(matchExpenseToQb(FINANCE, testData, "42")).rejects.toMatchObject({ status: 409 });
  });

  it("refuses an expense outside the org", async () => {
    await expect(qbCandidates(FINANCE, "no-such-expense")).rejects.toMatchObject({ status: 404 });
  });

  it("answers 503, not an empty list or a non-candidate, while QuickBooks is off", async () => {
    const id = await qbExpense({ purchases: ["42"] });
    bindPorts({
      signoff: directory({ finance: [3], board: [5] }),
      quickbooks: { refs: { paymentAccountId: async () => "card-1", vendorIdFor: async () => "vendor-1" } },
    });
    const notConnected = { status: 503, message: "QuickBooks is not connected" };
    await expect(qbCandidates(FINANCE, id)).rejects.toMatchObject(notConnected);
    await expect(matchExpenseToQb(FINANCE, id, "42")).rejects.toMatchObject(notConnected);
    expect(await linked(id)).toEqual({ qbTxnId: null, qbTxnEntity: null });
  });

  it("answers 503 while QuickBooks is off even with no payment account or Vendor set", async () => {
    const card = await qbExpense({ purchases: ["42"] });
    const owed = await qbExpense({ bills: ["42"] }, { reimbursement: true });
    bindPorts({
      signoff: directory({ finance: [3], board: [5] }),
      quickbooks: { refs: { paymentAccountId: async () => null, vendorIdFor: async () => null } },
    });
    const notConnected = { status: 503, message: "QuickBooks is not connected" };
    await expect(qbCandidates(FINANCE, card)).rejects.toMatchObject(notConnected);
    await expect(qbCandidates(FINANCE, owed)).rejects.toMatchObject(notConnected);
  });
});
