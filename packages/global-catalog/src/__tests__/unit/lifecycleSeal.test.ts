/**
 * The lifecycle seal over the catalog client's `Prisma.TypeMap`. Type assertions that run under
 * tsc; the single case only keeps this file a valid suite.
 */
import type { Equal, Expect, SealedWriteArgs, WrittenOnlyByItsMachine } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import type { Client, Governed, Tx } from "../../db";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import type { conflictResolutionMachine } from "../../workflows/conflict-resolution.machine";
import type { conversionChallengeMachine } from "../../workflows/conversion-challenge.machine";
import type { itemReferenceProposalMachine } from "../../workflows/item-reference-proposal.machine";
import type { provisionalProposalMachine } from "../../workflows/provisional-proposal.machine";

type TM = Prisma.TypeMap;
type Assignable<A, B> = [A] extends [B] ? true : false;

// Every machine's model and columns are governed, and nothing else is.
type StatusMachine = typeof provisionalProposalMachine | typeof itemReferenceProposalMachine | typeof conversionChallengeMachine;
type MachineColumns = { [M in StatusMachine as M["model"]]: NonNullable<M["column"] | M["mirror"]> } & {
  [M in typeof conflictResolutionMachine as M["model"]]: M["columns"][number];
};
export type _MachineColumnsGoverned = Expect<Equal<{ [N in keyof MachineColumns]: MachineColumns[N] }, Governed>>;

// Every write method takes only the brand for a governed column.
type Brand = WrittenOnlyByItsMachine | undefined;
type StatusBrands<A extends { create: { data: { status?: unknown } }; update: { data: { status?: unknown } }; updateMany: { data: { status?: unknown } } }> = [
  A["create"]["data"]["status"],
  A["update"]["data"]["status"],
  A["updateMany"]["data"]["status"],
];
export type _ProvisionalBrand = Expect<Equal<StatusBrands<SealedWriteArgs<TM, "ProvisionalItem", Governed>>, [Brand, Brand, Brand]>>;
export type _ReferenceProposalBrand = Expect<Equal<StatusBrands<SealedWriteArgs<TM, "ItemReferenceProposal", Governed>>, [Brand, Brand, Brand]>>;
export type _ChallengeBrand = Expect<Equal<StatusBrands<SealedWriteArgs<TM, "ConversionChallenge", Governed>>, [Brand, Brand, Brand]>>;
type ConflictUpsert = SealedWriteArgs<TM, "ReferenceConflict", Governed>["upsert"];
export type _ConflictBrand = Expect<Equal<[ConflictUpsert["create"]["resolvedAt"], ConflictUpsert["create"]["resolution"], ConflictUpsert["update"]["resolvedAt"], ConflictUpsert["update"]["resolution"]], [Brand, Brand, Brand, Brand]>>;

// The delegates refuse a governed column, directly and by a nested write, and accept the others.
type ProposalUpdate = Parameters<Tx["itemReferenceProposal"]["updateMany"]>[0];
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { status: "superseded" } }, ProposalUpdate>, false>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: { orgId: "o" }; data: { rejectionReason: "x" } }, ProposalUpdate>, true>>;
type ReferenceArgs = SealedWriteArgs<TM, "ItemReference", Governed>;
export type _NestedRefuses = Expect<Equal<Assignable<{ conversionChallenges: { updateMany: { where: { orgId: "o" }; data: { status: "accepted" } } } }, ReferenceArgs["update"]["data"]>, false>>;

// Reads are Prisma's own, and neither client is Prisma's full one or can extend itself.
export type _ReadsUnchanged = Expect<Equal<Tx["itemReferenceProposal"]["findUnique"], PrismaClient["itemReferenceProposal"]["findUnique"]>>;
export type _ClientNotFull = Expect<Equal<Assignable<Client, PrismaClient>, false>>;
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _NoExtends = Expect<Equal<["$extends" extends keyof Client ? true : false, "$extends" extends keyof Tx ? true : false], [false, false]>>;

describe("lifecycle seal over the catalog client", () => {
  it("compiles", () => {
    expect(true).toBe(true);
  });
});
