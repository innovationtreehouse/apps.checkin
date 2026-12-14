/**
 * The lifecycle seal over the receipt client's `Prisma.TypeMap`, a second client
 * beside the app's. Type assertions that run under tsc; the single case only keeps
 * this file a valid suite.
 */
import type { Equal, Expect, SealedClientOf, SealedModels, SealedTxOf, SealedWriteArgs, WrittenOnlyByItsMachine } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";

type TM = Prisma.TypeMap;
type Governed = { ReceiptDetail: "state" };
type Client = SealedClientOf<TM, PrismaClient, Governed>;
type Tx = SealedTxOf<TM, PrismaClient, Governed>;
type Assignable<A, B> = [A] extends [B] ? true : false;

type DetailArgs = SealedWriteArgs<TM, "ReceiptDetail", Governed>;
type ReceiptArgs = SealedWriteArgs<TM, "Receipt", Governed>;

// The governed model, and the receipt that writes it through a nested relation, are sealed.
export type _ModelsSealed = Expect<Equal<Assignable<"ReceiptDetail" | "Receipt", SealedModels<TM, Governed>>, true>>;

// Every write method takes only the brand for the stage column, in every arm of its data union.
type Brand = WrittenOnlyByItsMachine | undefined;
export type _UpdateBrand = Expect<Equal<DetailArgs["update"]["data"]["state"], Brand>>;
export type _UpdateManyBrand = Expect<Equal<DetailArgs["updateMany"]["data"]["state"], Brand>>;
export type _CreateBrand = Expect<Equal<DetailArgs["create"]["data"]["state"], Brand>>;
export type _UpsertBrand = Expect<Equal<[DetailArgs["upsert"]["create"]["state"], DetailArgs["upsert"]["update"]["state"]], [Brand, Brand]>>;

// The delegate refuses the stage and accepts the other columns.
type Detail = Tx["receiptDetail"];
export type _UpdateRefuses = Expect<Equal<Assignable<{ where: { id: "r" }; data: { state: "flow_error" } }, Parameters<Detail["update"]>[0]>, false>>;
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { state: "flow_error" } }, Parameters<Detail["updateMany"]>[0]>, false>>;
export type _UpdateAccepts = Expect<Equal<Assignable<{ where: { id: "r" }; data: { retailer: "x" } }, Parameters<Detail["update"]>[0]>, true>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { retailer: "x" } }, Parameters<Detail["updateMany"]>[0]>, true>>;

// A nested write from the receipt cannot set the stage; other nested writes can.
export type _NestedUpdateRefuses = Expect<
    Equal<Assignable<{ where: { id: "r" }; data: { details: { update: { state: "flow_error" } } } }, ReceiptArgs["update"]>, false>
>;
export type _NestedUpdateAccepts = Expect<Equal<Assignable<{ where: { id: "r" }; data: { details: { update: { retailer: "x" } } } }, ReceiptArgs["update"]>, true>>;

// A model in no registry keeps its delete, and the removed brand is unused here.
export type _DeleteKept = Expect<Equal<"delete" extends keyof Detail ? true : false, true>>;
export type _RemovedBrandUnused = Expect<Equal<Assignable<NestedDetail["delete"]>, false>>;

// Reads are Prisma's own, and neither client is Prisma's full one or can extend itself.
export type _ReadsUnchanged = Expect<Equal<Detail["findUnique"], PrismaClient["receiptDetail"]["findUnique"]>>;
export type _ClientNotFull = Expect<Equal<Assignable<Client, PrismaClient>, false>>;
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _NoExtends = Expect<Equal<["$extends" extends keyof Client ? true : false, "$extends" extends keyof Tx ? true : false], [false, false]>>;
type CallbackTx = Parameters<Parameters<Client["$transaction"]>[0]>[0];
export type _CallbackSealed = Expect<Equal<Assignable<Tx, CallbackTx>, true>>;

describe("lifecycle seal over the receipt client", () => {
    it("compiles", () => {
        expect(true).toBe(true);
    });
});
