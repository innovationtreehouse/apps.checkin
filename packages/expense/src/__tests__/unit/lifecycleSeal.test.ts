/**
 * The lifecycle seal over the expense client's `Prisma.TypeMap`. Type assertions that run under
 * tsc; the single case only keeps this file a valid suite.
 */
import type { Equal, Expect, SealedModels, SealedWriteArgs, WrittenOnlyByItsMachine } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { Client, Governed, Tx } from "../../db";
import type { Expense, Prisma, PrismaClient } from "../../generated/prisma/client";
import type { expenseMachine } from "../../workflows/expense.machine";

type TM = Prisma.TypeMap;
type Assignable<A, B> = [A] extends [B] ? true : false;

type ExpenseArgs = SealedWriteArgs<TM, "Expense", Governed>;

// Every column the expense machine writes is sealed.
type MachineColumns = NonNullable<(typeof expenseMachine)["column"] | (typeof expenseMachine)["mirror"]>;
export type _MachineColumnsGoverned = Expect<Equal<MachineColumns, Governed["Expense"]>>;

// The text column is out of the client: no write takes it and no read returns it.
type TextColumn<Row> = "stateText" extends keyof Row ? true : false;
export type _TextColumnHidden = Expect<Equal<[TextColumn<Prisma.ExpenseUncheckedCreateInput>, TextColumn<Prisma.ExpenseUncheckedUpdateInput>, TextColumn<Expense>], [false, false, false]>>;

export type _ModelSealed = Expect<Equal<Assignable<"Expense", SealedModels<TM, Governed>>, true>>;

// Every write method takes only the brand for the state.
type Brand = WrittenOnlyByItsMachine | undefined;
export type _UpdateBrand = Expect<Equal<ExpenseArgs["update"]["data"]["state"], Brand>>;
export type _UpdateManyBrand = Expect<Equal<ExpenseArgs["updateMany"]["data"]["state"], Brand>>;
export type _CreateBrand = Expect<Equal<ExpenseArgs["create"]["data"]["state"], Brand>>;
export type _UpsertBrand = Expect<Equal<[ExpenseArgs["upsert"]["create"]["state"], ExpenseArgs["upsert"]["update"]["state"]], [Brand, Brand]>>;

// The delegate refuses the state and accepts the other columns.
type Delegate = Tx["expense"];
export type _UpdateRefuses = Expect<Equal<Assignable<{ where: { id: "e" }; data: { state: "qb_error" } }, Parameters<Delegate["update"]>[0]>, false>>;
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { state: "qb_error" } }, Parameters<Delegate["updateMany"]>[0]>, false>>;
export type _UpdateAccepts = Expect<Equal<Assignable<{ where: { id: "e" }; data: { qbLastError: "x" } }, Parameters<Delegate["update"]>[0]>, true>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { qbLastError: "x" } }, Parameters<Delegate["updateMany"]>[0]>, true>>;

// Reads are Prisma's own, and neither client is Prisma's full one or can extend itself.
export type _ReadsUnchanged = Expect<Equal<Delegate["findUnique"], PrismaClient["expense"]["findUnique"]>>;
export type _ClientNotFull = Expect<Equal<Assignable<Client, PrismaClient>, false>>;
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _NoExtends = Expect<Equal<["$extends" extends keyof Client ? true : false, "$extends" extends keyof Tx ? true : false], [false, false]>>;
type CallbackTx = Parameters<Parameters<Client["$transaction"]>[0]>[0];
export type _CallbackSealed = Expect<Equal<Assignable<Tx, CallbackTx>, true>>;

describe("lifecycle seal over the expense client", () => {
  it("compiles", () => {
    expect(true).toBe(true);
  });
});
