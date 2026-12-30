/**
 * The lifecycle seal over the local-inventory client's `Prisma.TypeMap`. Type assertions that run
 * under tsc; the single case only keeps this file a valid suite.
 */
import type { Equal, Expect, SealedModels, SealedWriteArgs, WrittenOnlyByItsMachine } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import type { Db, Governed, Tx } from "../../lib/db/index";
import type { mergeConflictMachine } from "../../workflows/merge-conflict.machine";
import type { provisionalItemMachine } from "../../workflows/provisional-item.machine";

type TM = Prisma.TypeMap;
type Assignable<A, B> = [A] extends [B] ? true : false;

// Every column each machine writes is sealed, and nothing else is.
type Machines = typeof provisionalItemMachine | typeof mergeConflictMachine;
type ColumnsOf<M> = M extends { model: string; column?: infer C; mirror?: infer R } ? NonNullable<C | R> : never;
type MachineColumns = { [M in Machines as M["model"]]: ColumnsOf<M> };
export type _MachineColumnsGoverned = Expect<Equal<{ [N in keyof MachineColumns]: MachineColumns[N] }, Governed>>;

// Neither table has a relation, so no other model's writes reach one.
export type _ModelsSealed = Expect<Equal<SealedModels<TM, Governed>, "InventoryProvisionalItem" | "InventoryMergeConflict">>;

// Every write method takes only the brand for the status.
type Brand = WrittenOnlyByItsMachine | undefined;
type ProvisionalArgs = SealedWriteArgs<TM, "InventoryProvisionalItem", Governed>;
type ConflictArgs = SealedWriteArgs<TM, "InventoryMergeConflict", Governed>;
type DataStatuses<A extends Record<"create" | "update" | "updateMany", { data: { status?: unknown } }>> = [A["create"]["data"]["status"], A["update"]["data"]["status"], A["updateMany"]["data"]["status"]];
type UpsertStatuses<A extends { upsert: Record<"create" | "update", { status?: unknown }> }> = [A["upsert"]["create"]["status"], A["upsert"]["update"]["status"]];
export type _ProvisionalBrand = Expect<Equal<DataStatuses<ProvisionalArgs>, [Brand, Brand, Brand]>>;
export type _ProvisionalUpsertBrand = Expect<Equal<UpsertStatuses<ProvisionalArgs>, [Brand, Brand]>>;
export type _ConflictBrand = Expect<Equal<DataStatuses<ConflictArgs>, [Brand, Brand, Brand]>>;
export type _ConflictUpsertBrand = Expect<Equal<UpsertStatuses<ConflictArgs>, [Brand, Brand]>>;

// The delegates refuse the status and accept the other columns.
type Provisional = Tx["inventoryProvisionalItem"];
type Conflict = Tx["inventoryMergeConflict"];
export type _ProvisionalRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "approved" } }, Parameters<Provisional["updateMany"]>[0]>, false>>;
export type _ProvisionalAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { reconcileLastError: "x" } }, Parameters<Provisional["updateMany"]>[0]>, true>>;
export type _ConflictRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "resolved" } }, Parameters<Conflict["update"]>[0]>, false>>;
export type _ConflictAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { resolution: "x" } }, Parameters<Conflict["update"]>[0]>, true>>;

// Reads are Prisma's own, and neither client is Prisma's full one or can extend itself.
export type _ReadsUnchanged = Expect<Equal<Provisional["findUnique"], PrismaClient["inventoryProvisionalItem"]["findUnique"]>>;
export type _ClientNotFull = Expect<Equal<Assignable<Db, PrismaClient>, false>>;
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _NoExtends = Expect<Equal<["$extends" extends keyof Db ? true : false, "$extends" extends keyof Tx ? true : false], [false, false]>>;

describe("lifecycle seal over the local-inventory client", () => {
  it("compiles", () => {
    expect(true).toBe(true);
  });
});
