/**
 * The sealed client type: the Prisma client with each state machine's columns
 * removed from every write. A machine's columns are written only by
 * `apply` and `create` in `./machine.ts`; anywhere else, setting one is a
 * compile error naming {@link WrittenOnlyByItsMachine}.
 *
 * Type-only. The registry {@link Governed} names each machine's columns; a
 * model with no entry, and no relation to a model with one, keeps Prisma's own
 * delegate unchanged.
 */
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type * as runtime from "@prisma/client/runtime/client";

type Models = Prisma.TypeMap["model"];
export type ModelName = keyof Models;
type Ops<N extends ModelName> = Models[N]["operations"];
type Payload<N extends ModelName> = Models[N]["payload"];
export type Scalars<N extends ModelName> = Payload<N>["scalars"];

/** Each governed model and the columns its machine owns. */
export type Registry = { readonly [N in ModelName]?: keyof Scalars<N> & string };

/** The machine registry the app's client is sealed by. */
export type Governed = Record<never, never>;

declare const sealed: unique symbol;
/** What a sealed column accepts outside its machine: nothing a caller can construct. */
export type WrittenOnlyByItsMachine = { readonly [sealed]: true };

type Elem<X> = X extends readonly (infer E)[] ? E : X;
type Objects<N extends ModelName> = Payload<N>["objects"];
type TargetOf<P> = Elem<NonNullable<P>> extends { name: infer Target } ? Target : never;

/** Relation fields on `N` that lead to a governed model: a nested write through one could set its column. */
type GovernedRelations<N extends ModelName, G extends Registry> = {
    [K in keyof Objects<N>]: TargetOf<Objects<N>[K]> extends keyof G ? K : never;
}[keyof Objects<N>];

/** The fields of `N` that write data may not set under registry `G`. */
export type SealedFields<N extends ModelName, G extends Registry> =
    | (N extends keyof G ? NonNullable<G[N]> : never)
    | GovernedRelations<N, G>;

/** The models whose delegates `G` changes. */
export type SealedModels<G extends Registry> = {
    [N in ModelName]: [SealedFields<N, G>] extends [never] ? never : N;
}[ModelName];

/** One arm of a write-data union with the fields `F` typed as the brand. */
export type SealData<D, F extends PropertyKey> = D extends unknown
    ? Omit<D, F> & { [K in F]?: WrittenOnlyByItsMachine | undefined }
    : never;

type ArgsOf<N extends ModelName, Op extends keyof Ops<N>> = Ops<N>[Op] extends { args: infer A } ? A : never;

type SealDataArg<A, F extends PropertyKey> = A extends { data: infer D } ? Omit<A, "data"> & { data: SealData<D, F> } : A;
type SealManyArg<A, F extends PropertyKey> = A extends { data: infer D }
    ? Omit<A, "data"> & { data: D extends readonly (infer E)[] ? SealData<E, F>[] : SealData<D, F> }
    : A;
type SealUpsertArg<A, F extends PropertyKey> = A extends { create: infer C; update: infer U }
    ? Omit<A, "create" | "update"> & { create: SealData<C, F>; update: SealData<U, F> }
    : A;

/** The argument each sealed write method takes. */
export type SealedWriteArgs<N extends ModelName, F extends PropertyKey> = {
    create: SealDataArg<ArgsOf<N, "create">, F>;
    createMany: SealManyArg<ArgsOf<N, "createMany">, F>;
    update: SealDataArg<ArgsOf<N, "update">, F>;
    updateMany: SealDataArg<ArgsOf<N, "updateMany">, F>;
    upsert: SealUpsertArg<ArgsOf<N, "upsert">, F>;
};

type Returning<N extends ModelName, T, Op extends runtime.Types.Public.Operation> =
    Prisma.PrismaPromise<runtime.Types.Result.GetResult<Payload<N>, T, Op>>;

type SealedWrites = "create" | "createMany" | "createManyAndReturn" | "update" | "updateMany" | "updateManyAndReturn" | "upsert";

/**
 * A delegate whose writes cannot set the fields `F`. The write methods are
 * function-typed properties, which TypeScript checks contravariantly, so a sealed
 * delegate is not assignable to Prisma's full one. The `…AndReturn` writes are absent.
 */
export type SealedDelegate<N extends ModelName, D, F extends PropertyKey> = Omit<D, SealedWrites> & {
    create: <T extends SealedWriteArgs<N, F>["create"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, F>["create"]>) => Returning<N, T, "create">;
    createMany: <T extends SealedWriteArgs<N, F>["createMany"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, F>["createMany"]>) => Prisma.PrismaPromise<Prisma.BatchPayload>;
    update: <T extends SealedWriteArgs<N, F>["update"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, F>["update"]>) => Returning<N, T, "update">;
    updateMany: <T extends SealedWriteArgs<N, F>["updateMany"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, F>["updateMany"]>) => Prisma.PrismaPromise<Prisma.BatchPayload>;
    upsert: <T extends SealedWriteArgs<N, F>["upsert"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, F>["upsert"]>) => Returning<N, T, "upsert">;
};

type Seal<C, G extends Registry> = Omit<C, Uncapitalize<SealedModels<G>>> & {
    [N in SealedModels<G> as Uncapitalize<N>]: SealedDelegate<N, C[Uncapitalize<N> & keyof C], SealedFields<N, G>>;
};

type TransactionOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };

/** Both forms of `$transaction`, the callback form handing over the sealed transaction client. */
export type SealedTransaction<Tx> = {
    <P extends Prisma.PrismaPromise<unknown>[]>(arg: [...P], options?: TransactionOptions): Promise<runtime.Types.Utils.UnwrapTuple<P>>;
    <R>(fn: (tx: Tx) => Promise<R>, options?: TransactionOptions): Promise<R>;
};

export type SealedTxOf<G extends Registry> = Seal<Prisma.TransactionClient, G>;
export type SealedClientOf<G extends Registry> = Omit<Seal<PrismaClient, G>, "$transaction"> & {
    $transaction: SealedTransaction<SealedTxOf<G>>;
};

/** The transaction client sealed by {@link Governed}. */
export type SealedTx = SealedTxOf<Governed>;
/** The root client sealed by {@link Governed}. */
export type SealedClient = SealedClientOf<Governed>;
