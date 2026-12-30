/**
 * The lifecycle seal over the workflow-mapping client's `Prisma.TypeMap`. Type assertions that run
 * under tsc; the single case only keeps this file a valid suite.
 */
import type { Equal, Expect, SealedModels, SealedWriteArgs, WrittenOnlyByItsMachine } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { Client, Governed, Tx } from "../../db";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import type { receivedReceiptMachine } from "../../workflows/received-receipt.machine";

type TM = Prisma.TypeMap;
type Assignable<A, B> = [A] extends [B] ? true : false;

type ReceiptArgs = SealedWriteArgs<TM, "ReceivedReceipt", Governed>;
type LineArgs = SealedWriteArgs<TM, "ReceivedReceiptLineStatus", Governed>;

// Every column the machine writes is sealed.
type MachineColumns = NonNullable<(typeof receivedReceiptMachine)["column"] | (typeof receivedReceiptMachine)["mirror"]>;
export type _MachineColumnsGoverned = Expect<Equal<MachineColumns, Governed["ReceivedReceipt"]>>;

// A line status reaches its receipt by a nested write, so its model is sealed too.
export type _ModelsSealed = Expect<Equal<SealedModels<TM, Governed>, "ReceivedReceipt" | "ReceivedReceiptLineStatus">>;

// Every write method takes only the brand for the state.
type Brand = WrittenOnlyByItsMachine | undefined;
export type _UpdateBrand = Expect<Equal<ReceiptArgs["update"]["data"]["state"], Brand>>;
export type _UpdateManyBrand = Expect<Equal<ReceiptArgs["updateMany"]["data"]["state"], Brand>>;
export type _CreateBrand = Expect<Equal<ReceiptArgs["create"]["data"]["state"], Brand>>;
export type _UpsertBrand = Expect<Equal<[ReceiptArgs["upsert"]["create"]["state"], ReceiptArgs["upsert"]["update"]["state"]], [Brand, Brand]>>;
export type _NestedRefuses = Expect<Equal<Assignable<{ receivedReceipt: { update: { state: "resolved" } } }, LineArgs["update"]["data"]>, false>>;

// The delegate refuses the state and accepts the other columns.
type Delegate = Tx["receivedReceipt"];
export type _UpdateRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { state: "resolved" } }, Parameters<Delegate["update"]>[0]>, false>>;
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { state: "resolved" } }, Parameters<Delegate["updateMany"]>[0]>, false>>;
export type _UpdateAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { validationNotes: "x" } }, Parameters<Delegate["update"]>[0]>, true>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { validationNotes: "x" } }, Parameters<Delegate["updateMany"]>[0]>, true>>;

// Reads are Prisma's own, and neither client is Prisma's full one or can extend itself.
export type _ReadsUnchanged = Expect<Equal<Delegate["findUnique"], PrismaClient["receivedReceipt"]["findUnique"]>>;
export type _ClientNotFull = Expect<Equal<Assignable<Client, PrismaClient>, false>>;
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _NoExtends = Expect<Equal<["$extends" extends keyof Client ? true : false, "$extends" extends keyof Tx ? true : false], [false, false]>>;
type CallbackTx = Parameters<Parameters<Client["$transaction"]>[0]>[0];
export type _CallbackSealed = Expect<Equal<Assignable<Tx, CallbackTx>, true>>;

describe("lifecycle seal over the workflow-mapping client", () => {
  it("compiles", () => {
    expect(true).toBe(true);
  });
});
