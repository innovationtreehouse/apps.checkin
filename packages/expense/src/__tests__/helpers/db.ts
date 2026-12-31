import { describeDb as gate } from "@checkin/pg-test-harness";
import { getPrisma } from "../../db";
import type { Prisma } from "../../generated/prisma/client";
import type { ExpenseState } from "../../db/schema";
import { expenseState } from "../../workflows/expense.machine";

export const describeDb = gate("EXPENSE_DATABASE_URL");

/** The expense client unsealed, for fixtures that put an expense in a given state. */
export const unsealed = () => getPrisma();

/** The machine's state named `state`, as a fixture writes it. */
export function stateNamed(state: string): ExpenseState {
  const named = expenseState(state);
  if (!named) throw new Error(`The expense machine has no state '${state}'.`);
  return named;
}

/** Puts the expense straight into `state`, as a fixture: outside tests only the machine moves one. */
export function placeIn(id: string, state: string, also: Prisma.ExpenseUncheckedUpdateInput = {}) {
  return unsealed().expense.update({ where: { id }, data: { ...also, state: stateNamed(state) } });
}
