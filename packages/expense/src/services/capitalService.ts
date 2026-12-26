// Capital review, depreciation cycle and the ITFA capital register (FE4). FINANCE only.
import type { ExpenseLineItem } from "../generated/prisma/client";
import { db, type Tx } from "../db";
import type { ExpensePrincipal } from "../contract";
import { getOrgId } from "../runtime";
import { actorOf } from "../lib/caller";
import { writeAudit } from "../lib/audit";
import { dropHandSetAccount } from "../lib/account-types";
import { drainExpense } from "../lib/financial-flow";
import { advanceWorkflowInTx, type Actor } from "../lib/workflow-engine";
import { linkAssets, registerAssets, unitCosts, unitsOf } from "../lib/capital-register";
import { bookedLineCents } from "../qb-write";
import { reimburseeUnknown } from "../lib/signoff";
import { route } from "@checkin/lifecycle";
import { expenseMachine } from "../workflows/expense.machine";
import { capitalReviewSubmitted } from "../workflows/expense.routing";
import { createExpenseRepository } from "../repositories/expense";
import { requireFinance } from "./approvalService";
import { capitalWaitsOn, designate, setPeriod, type CapitalLineStore, type CapitalReviewInput, type SetDepreciationCycleInput } from "./capitalReview";
import { ServiceError } from "@checkin/component-kit";

const expenseRepo = createExpenseRepository(db);

async function loadExpense(expenseId: string, stateName: "capital_review" | "set_depreciation_cycle") {
  const expense = await expenseRepo.findExpenseById(expenseId, await getOrgId());
  if (!expense) throw new ServiceError(404, "Expense not found");
  if (expense.stage !== stateName) throw new ServiceError(400, `Expense is not in ${stateName} state`);
  if (reimburseeUnknown(expense)) throw new ServiceError(409, "The reimbursee is unknown; FINANCE sets it before capital review");
  return expense;
}

/** Binds the capital review to an expense's lines, its audit log and its state, inside its transaction. */
function expenseLineStore(tx: Tx, actor: Actor, expenseId: string, orgId: string) {
  let rows = new Map<number, ExpenseLineItem>();
  const store: CapitalLineStore = {
    async lines() {
      const found = await tx.expenseLineItem.findMany({ where: { expenseId } });
      rows = new Map(found.map((r) => [r.id, r]));
      return found.map((r) => ({ id: r.id, isCapital: r.isCapital, budgetOwnerId: r.capitalBudgetOwnerId, depreciationYears: r.depreciationYears }));
    },
    async save(step, line, before) {
      if (step === "designated" && before.isCapital !== line.isCapital) await dropHandSetAccount(tx, actor, expenseId, rows.get(line.id)!);
      await tx.expenseLineItem.update({
        where: { id: line.id, expenseId },
        data: { isCapital: line.isCapital, capitalBudgetOwnerId: line.budgetOwnerId, depreciationYears: line.depreciationYears },
      });
      await writeAudit(tx, actor, step === "designated"
        ? { expenseId, action: "capital_designation_set", lineItemId: line.id, valueAfter: line.isCapital ? "capital" : "non_capital" }
        : { expenseId, action: "depreciation_cycle_set", lineItemId: line.id, valueAfter: `${line.depreciationYears}y/owner:${line.budgetOwnerId}` });
    },
    // The only move out of capital_review and set_depreciation_cycle; it lands where the lines say.
    async afterStep(step) {
      const lines = await store.lines();
      const waitsOn = capitalWaitsOn(lines);
      const landsIn = waitsOn === "designation" ? "capital_review" : waitsOn === "period" ? "set_depreciation_cycle" : "qb_pending";
      const currentState = step === "designated" ? "capital_review" : "set_depreciation_cycle";
      const event = step === "designated"
        ? route(capitalReviewSubmitted, "capital_review", { hasCapitalItems: lines.some((l) => l.isCapital) })
        : "setDepreciation";
      const next = expenseMachine.events[event].to;
      if (next !== landsIn) throw new Error(`expense state divergence: machine→${next}, service→${landsIn} (from ${currentState} + ${event})`);
      await advanceWorkflowInTx(tx, {
        expenseId,
        orgId,
        currentState,
        event,
        actor,
        action: step === "designated" ? "capital_review_submitted" : "depreciation_cycle_set",
      });
    },
  };
  return { store, rows: () => [...rows.values()] };
}

export async function submitCapitalReview(
  principal: ExpensePrincipal,
  expenseId: string,
  input: CapitalReviewInput,
): Promise<void> {
  requireFinance(principal);
  const actor = actorOf(principal);
  const expense = await loadExpense(expenseId, "capital_review");

  await db.$transaction((tx) => designate(expenseLineStore(tx, actor, expenseId, expense.orgId).store, input));

  if (!input.lineItems.some((li) => li.isCapital)) await drainExpense(expense.orgId, expenseId);
}

/** Sets each capital line's cycle and registers one ITFA asset per unit; a backfilled line links its seeded assets instead. */
export async function setDepreciationCycle(
  principal: ExpensePrincipal,
  expenseId: string,
  input: SetDepreciationCycleInput,
): Promise<void> {
  requireFinance(principal);
  const actor = actorOf(principal);
  const expense = await loadExpense(expenseId, "set_depreciation_cycle");

  await db.$transaction((tx) => {
    const { store, rows } = expenseLineStore(tx, actor, expenseId, expense.orgId);
    return setPeriod(store, input, async (line, item) => {
      const row = rows().find((r) => r.id === line.id)!;
      const units = unitsOf(row.quantity);
      if (!expense.backfill && item.seededAssetNumbers) throw new ServiceError(400, "Only a backfilled expense links seeded asset numbers");
      if (expense.backfill && item.seededAssetNumbers?.length !== units) {
        throw new ServiceError(400, `Line item ${line.id} needs a seeded asset number for each of its ${units} units`);
      }
      const source = { kind: "expense_line" as const, expenseId, lineItemId: line.id };
      if (item.seededAssetNumbers) {
        await linkAssets(tx, actor, expense.orgId, source, item.seededAssetNumbers);
      } else {
        const booked = bookedLineCents(expense, rows()).get(line.id)!;
        const assets = unitCosts(booked, units).map((costCents) => ({
          costCents, acquisitionDate: expense.receiptDate, depreciationYears: item.depreciationYears, description: row.description,
        }));
        await registerAssets(tx, actor, expense.orgId, source, assets);
      }
    });
  });

  await drainExpense(expense.orgId, expenseId);
}
