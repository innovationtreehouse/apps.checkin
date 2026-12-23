import { describeDb as gate } from "@checkin/pg-test-harness";
import { getPrisma } from "../../db";
import type { Prisma } from "../../generated/prisma/client";
import { expenseState } from "../../workflows/expense.machine";

export const describeDb = gate("EXPENSE_DATABASE_URL");

/** The expense client unsealed, for fixtures that put an expense in a given state. */
export const unsealed = () => getPrisma();

/** Both state columns for `state`, as a fixture writes them. */
export const stateColumns = (state: string) => ({ state, stage: expenseState(state) ?? undefined });

/** Puts the expense straight into `state`, as a fixture: outside tests only the machine moves one. */
export function placeIn(id: string, state: string, also: Prisma.ExpenseUncheckedUpdateInput = {}) {
  return unsealed().expense.update({ where: { id }, data: { ...also, ...stateColumns(state) } });
}
