/**
 * The sealed client type: the Prisma client with each state machine's columns
 * removed from the data of every model write method, nested writes included. A
 * machine's columns are written only by `apply` and `create` in `./machine.ts`;
 * anywhere else, setting one through a model method is a compile error naming
 * {@link WrittenOnlyByItsMachine}. `$extends`, which would return a client with
 * Prisma's full delegates, is absent. Raw SQL (`$executeRaw`, `$executeRawUnsafe`)
 * keeps Prisma's types and can still write one.
 *
 * Type-only. The registry {@link Governed} names each machine's columns. A
 * model from which no chain of nested writes reaches a governed model keeps
 * Prisma's own delegate unchanged.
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
export type Governed = { OrgMembership: "status" };

declare const sealed: unique symbol;
/** What a sealed column accepts outside its machine: nothing a caller can construct. */
export type WrittenOnlyByItsMachine = { readonly [sealed]: true };

type Elem<X> = X extends readonly (infer E)[] ? E : X;
type Objects<N extends ModelName> = Payload<N>["objects"];
type PayloadName<E> = E extends { name: infer Target extends ModelName } ? Target : never;
type TargetOf<P> = PayloadName<Elem<NonNullable<P>>>;
/** The model a relation field of `N` leads to. */
type RelationTarget<N extends ModelName, K> = K extends keyof Objects<N> ? TargetOf<Objects<N>[K]> : never;
type Neighbours<N extends ModelName> = TargetOf<Objects<N>[keyof Objects<N>]>;

/** `S` plus every model with a relation into `S`, repeated until nothing is added. */
type Closure<S extends ModelName> = (
    | { [N in ModelName]: [Neighbours<N> & S] extends [never] ? never : N }[ModelName]
    | S
) extends infer Next extends ModelName
    ? [Exclude<Next, S>] extends [never]
        ? S
        : Closure<Next>
    : never;

/**
 * The models whose writes `G` changes: each governed model, and each model from
 * which a chain of nested relation writes reaches one.
 */
export type SealedModels<G extends Registry> = [keyof G] extends [never] ? never : Closure<keyof G & ModelName>;

/** The columns of `N` that `G` gives to a machine. */
export type OwnColumns<N extends ModelName, G extends Registry> = N extends keyof G ? NonNullable<G[N]> : never;

/**
 * Write data for model `N` with every machine column `G` names typed as the
 * brand, at this level and in every nested write through a relation that leads
 * to a sealed model. Distributes over the arms of Prisma's data unions.
 */
export type SealData<N extends ModelName, D, G extends Registry> = D extends unknown
    ? {
          [K in keyof D]: K extends OwnColumns<N, G>
              ? WrittenOnlyByItsMachine | undefined
              : RelationTarget<N, K> extends SealedModels<G>
                ? SealNested<RelationTarget<N, K>, D[K], G>
                : D[K];
      }
    : never;

type SealOne<N extends ModelName, D, G extends Registry> = D extends readonly (infer E)[] ? SealData<N, E, G>[] : SealData<N, D, G>;
type RequiresData<E> = E extends { data: unknown } ? (Partial<Pick<E, "data">> extends Pick<E, "data"> ? false : true) : false;
type SealDataKey<N extends ModelName, E, G extends Registry> = E extends unknown
    ? RequiresData<E> extends true
        ? { [K in keyof E]: K extends "data" ? SealOne<N, E[K], G> : E[K] }
        : SealData<N, E, G>
    : never;
type SealKeys<N extends ModelName, E, Keys extends PropertyKey, G extends Registry> = E extends unknown
    ? { [K in keyof E]: K extends Keys ? SealData<N, E[K], G> : E[K] }
    : never;
type EachOf<V, F> = V extends readonly unknown[] ? F[] : F;

/** A nested relation write (`create`, `update`, `upsert`, …) into model `N`. */
type SealNested<N extends ModelName, V, G extends Registry> = V extends unknown
    ? {
          [Op in keyof V]: Op extends "create"
              ? SealOne<N, V[Op], G>
              : Op extends "update" | "updateMany" | "createMany"
                ? EachOf<V[Op], SealDataKey<N, Elem<V[Op]>, G>>
                : Op extends "upsert" | "connectOrCreate"
                  ? EachOf<V[Op], SealKeys<N, Elem<V[Op]>, "create" | "update", G>>
                  : V[Op];
      }
    : never;

type ArgsOf<N extends ModelName, Op extends keyof Ops<N>> = Ops<N>[Op] extends { args: infer A } ? A : never;

type SealDataArg<N extends ModelName, A, G extends Registry> = A extends { data: infer D } ? Omit<A, "data"> & { data: SealOne<N, D, G> } : A;
type SealUpsertArg<N extends ModelName, A, G extends Registry> = A extends { create: infer C; update: infer U }
    ? Omit<A, "create" | "update"> & { create: SealData<N, C, G>; update: SealData<N, U, G> }
    : A;

/** The argument each sealed write method of `N` takes under registry `G`. */
export type SealedWriteArgs<N extends ModelName, G extends Registry> = {
    create: SealDataArg<N, ArgsOf<N, "create">, G>;
    createMany: SealDataArg<N, ArgsOf<N, "createMany">, G>;
    update: SealDataArg<N, ArgsOf<N, "update">, G>;
    updateMany: SealDataArg<N, ArgsOf<N, "updateMany">, G>;
    upsert: SealUpsertArg<N, ArgsOf<N, "upsert">, G>;
};

type Returning<N extends ModelName, T, Op extends runtime.Types.Public.Operation> =
    Prisma.PrismaPromise<runtime.Types.Result.GetResult<Payload<N>, T, Op>>;

type SealedWrites = "create" | "createMany" | "createManyAndReturn" | "update" | "updateMany" | "updateManyAndReturn" | "upsert";

/**
 * A delegate whose writes cannot set the machine columns of `G`. The write methods are
 * function-typed properties, which TypeScript checks contravariantly, so a sealed
 * delegate is not assignable to Prisma's full one. The `…AndReturn` writes are absent.
 */
export type SealedDelegate<N extends ModelName, D, G extends Registry> = Omit<D, SealedWrites> & {
    create: <T extends SealedWriteArgs<N, G>["create"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G>["create"]>) => Returning<N, T, "create">;
    createMany: <T extends SealedWriteArgs<N, G>["createMany"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G>["createMany"]>) => Prisma.PrismaPromise<Prisma.BatchPayload>;
    update: <T extends SealedWriteArgs<N, G>["update"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G>["update"]>) => Returning<N, T, "update">;
    updateMany: <T extends SealedWriteArgs<N, G>["updateMany"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G>["updateMany"]>) => Prisma.PrismaPromise<Prisma.BatchPayload>;
    upsert: <T extends SealedWriteArgs<N, G>["upsert"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G>["upsert"]>) => Returning<N, T, "upsert">;
};

type Seal<C, G extends Registry> = Omit<C, Uncapitalize<SealedModels<G>> | "$extends"> & {
    [N in SealedModels<G> as Uncapitalize<N>]: SealedDelegate<N, C[Uncapitalize<N> & keyof C], G>;
};

type TransactionOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };

/** Both forms of `$transaction`, the callback form handing over the sealed transaction client. */
export type SealedTransaction<Tx> = {
    <P extends Prisma.PrismaPromise<unknown>[]>(arg: [...P], options?: TransactionOptions): Promise<runtime.Types.Utils.UnwrapTuple<P>>;
    <R>(fn: (tx: Tx) => Promise<R>, options?: TransactionOptions): Promise<R>;
};

/** Prisma's transaction client keeps `$transaction`, which would hand its callback the full client, so it is sealed too. */
export type SealedTxOf<G extends Registry> = Omit<Seal<Prisma.TransactionClient, G>, "$transaction"> & {
    $transaction: SealedTransaction<SealedTxOf<G>>;
};
export type SealedClientOf<G extends Registry> = Omit<Seal<PrismaClient, G>, "$transaction"> & {
    $transaction: SealedTransaction<SealedTxOf<G>>;
};

/** The transaction client sealed by {@link Governed}. */
export type SealedTx = SealedTxOf<Governed>;
/** The root client sealed by {@link Governed}. */
export type SealedClient = SealedClientOf<Governed>;
