/**
 * The lifecycle seal over the receipt client's `Prisma.TypeMap`, a second client
 * beside the app's. Type assertions that run under tsc; the single case only keeps
 * this file a valid suite.
 */
import type { Equal, Expect, SealedModels, SealedWriteArgs, WrittenOnlyByItsMachine } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { Db as Client, Governed, Tx } from "../../db";
import type { Prisma, PrismaClient, ReceiptDetail } from "../../generated/prisma/client";
import type { receiptMachine } from "../../workflows/receipt.machine";

type TM = Prisma.TypeMap;
type Assignable<A, B> = [A] extends [B] ? true : false;

type DetailArgs = SealedWriteArgs<TM, "ReceiptDetail", Governed>;
type ReceiptArgs = SealedWriteArgs<TM, "Receipt", Governed>;

// Every column the receipt machine writes is sealed.
type MachineColumns = NonNullable<(typeof receiptMachine)["column"] | (typeof receiptMachine)["mirror"]>;
export type _MachineColumnsGoverned = Expect<Equal<MachineColumns, Governed["ReceiptDetail"]>>;

// The text column is out of the client: no write takes it and no read returns it.
type TextColumn<Row> = "state" extends keyof Row ? true : false;
export type _TextColumnHidden = Expect<Equal<[TextColumn<Prisma.ReceiptDetailUncheckedCreateInput>, TextColumn<Prisma.ReceiptDetailUncheckedUpdateInput>, TextColumn<ReceiptDetail>], [false, false, false]>>;

// The governed model, and the receipt that writes it through a nested relation, are sealed.
export type _ModelsSealed = Expect<Equal<Assignable<"ReceiptDetail" | "Receipt", SealedModels<TM, Governed>>, true>>;

// Every write method takes only the brand for the state column, in every arm of its data union.
type Brand = WrittenOnlyByItsMachine | undefined;
export type _UpdateBrand = Expect<Equal<DetailArgs["update"]["data"]["stage"], Brand>>;
export type _UpdateManyBrand = Expect<Equal<DetailArgs["updateMany"]["data"]["stage"], Brand>>;
export type _CreateBrand = Expect<Equal<DetailArgs["create"]["data"]["stage"], Brand>>;
export type _UpsertBrand = Expect<Equal<[DetailArgs["upsert"]["create"]["stage"], DetailArgs["upsert"]["update"]["stage"]], [Brand, Brand]>>;

// The delegate refuses the stage and accepts the other columns.
type Detail = Tx["receiptDetail"];
export type _UpdateRefuses = Expect<Equal<Assignable<{ where: { id: "r" }; data: { stage: "flow_error" } }, Parameters<Detail["update"]>[0]>, false>>;
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { stage: "flow_error" } }, Parameters<Detail["updateMany"]>[0]>, false>>;
export type _UpdateAccepts = Expect<Equal<Assignable<{ where: { id: "r" }; data: { retailer: "x" } }, Parameters<Detail["update"]>[0]>, true>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { retailer: "x" } }, Parameters<Detail["updateMany"]>[0]>, true>>;

// A nested write from the receipt cannot set the stage; other nested writes can.
export type _NestedUpdateRefuses = Expect<
    Equal<Assignable<{ where: { id: "r" }; data: { details: { update: { stage: "flow_error" } } } }, ReceiptArgs["update"]>, false>
>;
export type _NestedUpdateAccepts = Expect<Equal<Assignable<{ where: { id: "r" }; data: { details: { update: { retailer: "x" } } } }, ReceiptArgs["update"]>, true>>;

// A governed model outside the removed registry keeps its delete.
export type _DeleteKept = Expect<Equal<"delete" extends keyof Detail ? true : false, true>>;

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
