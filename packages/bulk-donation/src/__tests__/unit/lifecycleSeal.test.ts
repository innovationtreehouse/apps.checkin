/**
 * The lifecycle seal over the bulk-donation client's `Prisma.TypeMap`. Type assertions that run
 * under tsc; the single case only keeps this file a valid suite.
 */
import type { Equal, Expect, SealedModels, SealedWriteArgs, WrittenOnlyByItsMachine } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { Client, Governed, PrismaTransactionClient as Tx, Removed } from "../../db";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import type { disbursementMachine } from "../../workflows/disbursement.machine";

type TM = Prisma.TypeMap;
type Assignable<A, B> = [A] extends [B] ? true : false;
type Args = SealedWriteArgs<TM, "DisbursementSnapshot", Governed, Removed>;

// Every column the machine writes is sealed.
export type _MachineColumnsGoverned = Expect<Equal<NonNullable<(typeof disbursementMachine)["column"]>, Governed["DisbursementSnapshot"]>>;
export type _ModelsSealed = Expect<Equal<SealedModels<TM, Governed, Removed>, "DisbursementSnapshot">>;

// Every write method takes only the brand for the state.
type Brand = WrittenOnlyByItsMachine | undefined;
export type _UpdateBrand = Expect<Equal<Args["update"]["data"]["state"], Brand>>;
export type _CreateBrand = Expect<Equal<Args["create"]["data"]["state"], Brand>>;
export type _UpsertBrand = Expect<Equal<[Args["upsert"]["create"]["state"], Args["upsert"]["update"]["state"]], [Brand, Brand]>>;

// The delegate refuses the state, accepts the other columns, and cannot delete.
type Delegate = Tx["disbursementSnapshot"];
type Where = { orgId: "o"; disbursementId: "d" };
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: Where; data: { state: "completed" } }, Parameters<Delegate["updateMany"]>[0]>, false>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: Where; data: { version: 1 } }, Parameters<Delegate["updateMany"]>[0]>, true>>;
export type _NoDeletes = Expect<Equal<Extract<keyof Delegate, "delete" | "deleteMany">, never>>;

// Reads are Prisma's own, and neither client is Prisma's full one or can extend itself.
export type _ReadsUnchanged = Expect<Equal<Delegate["findFirst"], PrismaClient["disbursementSnapshot"]["findFirst"]>>;
export type _ClientNotFull = Expect<Equal<Assignable<Client, PrismaClient>, false>>;
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _NoExtends = Expect<Equal<["$extends" extends keyof Client ? true : false, "$extends" extends keyof Tx ? true : false], [false, false]>>;

describe("lifecycle seal over the bulk-donation client", () => {
  it("compiles", () => {
    expect(true).toBe(true);
  });
});
