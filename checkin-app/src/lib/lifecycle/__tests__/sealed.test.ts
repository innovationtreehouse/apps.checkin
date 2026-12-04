/**
 * Type assertions for the sealed client. They run under tsc; the single jest
 * case only keeps this file a valid suite.
 */
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { Equal, Expect } from "..";
import type {
    Governed,
    SealData,
    SealedClient,
    SealedClientOf,
    SealedFields,
    SealedModels,
    SealedTx,
    SealedTxOf,
    SealedWriteArgs,
    WrittenOnlyByItsMachine,
} from "../sealed";

type Assignable<A, B> = [A] extends [B] ? true : false;

/** A registry entry that exists only here. */
type TestRegistry = { OrgMembership: "status" };
type Tx = SealedTxOf<TestRegistry>;
type Client = SealedClientOf<TestRegistry>;
type Args = SealedWriteArgs<"OrgMembership", "status">;
type HouseholdArgs = SealedWriteArgs<"Household", SealedFields<"Household", TestRegistry>>;

// The app's registry is empty: nothing is sealed, and its clients stand in for Prisma's.
export type _GovernedEmpty = Expect<Equal<keyof Governed, never>>;
export type _NothingSealed = Expect<Equal<SealedModels<Governed>, never>>;
export type _EmptyTxIsFull = Expect<Equal<Assignable<SealedTx, Prisma.TransactionClient>, true>>;
export type _FullTxIsEmptySealed = Expect<Equal<Assignable<Prisma.TransactionClient, SealedTx>, true>>;
export type _EmptyDelegateUnchanged = Expect<Equal<SealedClient["orgMembership"], PrismaClient["orgMembership"]>>;

// A registered column, and every relation leading to its model, is sealed.
export type _OwnColumn = Expect<Equal<SealedFields<"OrgMembership", TestRegistry>, "status">>;
export type _RelationSealed = Expect<Equal<SealedFields<"Household", TestRegistry>, "orgMembership">>;
export type _UnrelatedUntouched = Expect<Equal<SealedFields<"Program", TestRegistry>, never>>;
export type _ModelsSealed = Expect<Equal<Assignable<"OrgMembership" | "Household", SealedModels<TestRegistry>>, true>>;

// The column accepts only the brand, in every arm of the data union.
type UpdateData = SealData<Prisma.OrgMembershipUpdateArgs["data"], "status">;
export type _BrandOnly = Expect<Equal<UpdateData["status"], WrittenOnlyByItsMachine | undefined>>;

// Each write method refuses the column and accepts the others.
export type _UpdateRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "ACTIVE" } }, Args["update"]>, false>>;
export type _UpdateAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { isVolunteerFamily: true } }, Args["update"]>, true>>;
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "DENIED" } }, Args["updateMany"]>, false>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { notRenewingYear: null } }, Args["updateMany"]>, true>>;
export type _CreateRefuses = Expect<Equal<Assignable<{ data: { householdId: 1; status: "ACTIVE" } }, Args["create"]>, false>>;
export type _CreateAccepts = Expect<Equal<Assignable<{ data: { householdId: 1 } }, Args["create"]>, true>>;
export type _CreateManyArrayRefuses = Expect<Equal<Assignable<{ data: { householdId: 1; status: "ACTIVE" }[] }, Args["createMany"]>, false>>;
export type _CreateManyOneRefuses = Expect<Equal<Assignable<{ data: { householdId: 1; status: "ACTIVE" } }, Args["createMany"]>, false>>;
export type _CreateManyAccepts = Expect<Equal<Assignable<{ data: { householdId: 1 }[]; skipDuplicates: true }, Args["createMany"]>, true>>;
export type _UpsertUpdateRefuses = Expect<
    Equal<Assignable<{ where: { householdId: 1 }; update: { status: "ACTIVE" }; create: { householdId: 1 } }, Args["upsert"]>, false>
>;
export type _UpsertCreateRefuses = Expect<
    Equal<Assignable<{ where: { householdId: 1 }; update: { isVolunteerFamily: true }; create: { householdId: 1; status: "ACTIVE" } }, Args["upsert"]>, false>
>;
export type _UpsertAccepts = Expect<
    Equal<Assignable<{ where: { householdId: 1 }; update: { isVolunteerFamily: true }; create: { householdId: 1 } }, Args["upsert"]>, true>
>;

// A nested write through a relation to the governed model is refused; the model's other fields are not.
export type _NestedUpdateRefuses = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { orgMembership: { update: { status: "ACTIVE" } } } }, HouseholdArgs["update"]>, false>
>;
export type _NestedCreateRefuses = Expect<
    Equal<Assignable<{ data: { name: "x"; orgMembership: { create: { status: "ACTIVE" } } } }, HouseholdArgs["create"]>, false>
>;
export type _HouseholdAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { name: "x" } }, HouseholdArgs["update"]>, true>>;

// The delegate's methods take the sealed arguments, and the `…AndReturn` writes are gone.
type Delegate = Tx["orgMembership"];
export type _DelegateUpdate = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "ACTIVE" } }, Parameters<Delegate["update"]>[0]>, false>>;
export type _DelegateUpdateOk = Expect<Equal<Assignable<{ where: { id: 1 }; data: { isVolunteerFamily: true } }, Parameters<Delegate["update"]>[0]>, true>>;
export type _NoAndReturn = Expect<Equal<"updateManyAndReturn" extends keyof Delegate ? true : false, false>>;
export type _ReadsUnchanged = Expect<Equal<Delegate["findUnique"], PrismaClient["orgMembership"]["findUnique"]>>;

// A sealed client cannot be handed to code typed with Prisma's full client.
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _ClientNotFull = Expect<Equal<Assignable<Client, PrismaClient>, false>>;

// Both forms of $transaction: the callback receives the sealed client, the array form unwraps its promises.
type CallbackTx = Parameters<Parameters<Client["$transaction"]>[0]>[0];
export type _CallbackSealed = Expect<Equal<Assignable<Tx, CallbackTx>, true>>;
declare const client: Client;
declare const countA: Prisma.PrismaPromise<number>;
declare const nameB: Prisma.PrismaPromise<string>;
const batched = () => client.$transaction([countA, nameB]);
export type _ArrayForm = Expect<Equal<Awaited<ReturnType<typeof batched>>, [number, string]>>;

describe("sealed client types", () => {
    it("compiles", () => {
        expect(batched).toBeInstanceOf(Function);
    });
});
