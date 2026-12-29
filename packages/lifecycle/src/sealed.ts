/**
 * The sealed client type: a Prisma client with each registry's columns removed
 * from the data of every model write method, nested writes included. A registered
 * column is written only by the engine in `./machine.ts`, or by the one command
 * module handed its model's full delegate through `ownedDelegate`; anywhere else,
 * setting one through a model method is a compile error naming
 * {@link WrittenOnlyByItsMachine}. A registered relation field is sealed the same
 * way, whatever the nested write (`connect`, `create`, `disconnect`, …), so the
 * relation that sets a foreign-key column cannot write it past the seal. A model
 * in {@link Removed} has no `delete` or `deleteMany`, and a nested delete of its
 * rows takes only {@link RemovedOnlyByItsMachine}: its rows are deleted only by
 * `remove`. `$extends`, which would return a client with Prisma's full delegates,
 * is absent. Raw SQL (`$executeRaw`, `$executeRawUnsafe`) keeps Prisma's types and
 * can still write one.
 *
 * Type-only, and generic over the generated client: `TM` is its `Prisma.TypeMap`
 * and `Client` its `PrismaClient`. Each client names its own registries: `G`, the
 * sealed columns and relation fields of each model, and `X`, the models only
 * `remove` deletes. A model from which no chain of nested writes reaches a governed
 * or removed model keeps Prisma's own delegate unchanged.
 */
import type * as runtime from "@prisma/client/runtime/client";
import type { StrictArgs } from "./strictArgs";

/** What the seal reads of a generated client's `Prisma.TypeMap`. */
export type TypeMapShape = {
    meta: { txIsolationLevel: string };
    model: { [N: string]: { payload: runtime.Types.Payload; operations: object } };
};

type Models<TM extends TypeMapShape> = TM["model"];
export type ModelName<TM extends TypeMapShape> = keyof Models<TM> & string;
type Ops<TM extends TypeMapShape, N extends ModelName<TM>> = Models<TM>[N]["operations"];
type Payload<TM extends TypeMapShape, N extends ModelName<TM>> = Models<TM>[N]["payload"];
export type Scalars<TM extends TypeMapShape, N extends ModelName<TM>> = Payload<TM, N>["scalars"];

type Objects<TM extends TypeMapShape, N extends ModelName<TM>> = Payload<TM, N>["objects"];

/**
 * Each governed model and the fields only its writer sets: scalar columns, and
 * relation fields. Sealing a foreign-key column takes its relation field too, on
 * both sides of the relation, since a nested write through either sets the column.
 */
export type Registry<TM extends TypeMapShape> = { readonly [N in ModelName<TM>]?: (keyof Scalars<TM, N> | keyof Objects<TM, N>) & string };

declare const sealed: unique symbol;
/** What a sealed column or relation field accepts outside its writer: nothing a caller can construct. */
export type WrittenOnlyByItsMachine = { readonly [sealed]: true };
declare const removed: unique symbol;
/** What a nested delete of a removed model's rows accepts: nothing a caller can construct. */
export type RemovedOnlyByItsMachine = { readonly [removed]: true };
type Elem<V> = V extends readonly (infer E)[] ? E : V;
type PayloadName<TM extends TypeMapShape, E> = E extends { name: infer Target extends ModelName<TM> } ? Target : never;
type TargetOf<TM extends TypeMapShape, P> = PayloadName<TM, Elem<NonNullable<P>>>;
/** The model a relation field of `N` leads to. */
type RelationTarget<TM extends TypeMapShape, N extends ModelName<TM>, K> = K extends keyof Objects<TM, N> ? TargetOf<TM, Objects<TM, N>[K]> : never;
type Neighbours<TM extends TypeMapShape, N extends ModelName<TM>> = TargetOf<TM, Objects<TM, N>[keyof Objects<TM, N>]>;

/** `S` plus every model with a relation into `S`, repeated until nothing is added. */
type Closure<TM extends TypeMapShape, S extends ModelName<TM>> = (
    | { [N in ModelName<TM>]: [Neighbours<TM, N> & S] extends [never] ? never : N }[ModelName<TM>]
    | S
) extends infer Next extends ModelName<TM>
    ? [Exclude<Next, S>] extends [never]
        ? S
        : Closure<TM, Next>
    : never;

/**
 * The models whose writes `G` and `X` change: each governed or removed model, and
 * each model from which a chain of nested relation writes reaches one.
 */
export type SealedModels<TM extends TypeMapShape, G extends Registry<TM>, X extends ModelName<TM> = never> = [(keyof G & ModelName<TM>) | X] extends [never]
    ? never
    : Closure<TM, (keyof G & ModelName<TM>) | X>;

/** The columns and relation fields of `N` that `G` seals. */
export type OwnColumns<N extends string, G> = N extends keyof G ? NonNullable<G[N]> : never;

/**
 * Write data for model `N` with every column and relation field `G` names typed
 * as the brand, at this level and in every nested write through a relation that leads
 * to a sealed model, where a nested delete of a model in `X` takes only its own
 * brand. Distributes over the arms of Prisma's data unions.
 */
export type SealData<TM extends TypeMapShape, N extends ModelName<TM>, D, G extends Registry<TM>, X extends ModelName<TM> = never> = D extends unknown
    ? {
          [K in keyof D]: K extends OwnColumns<N, G>
              ? WrittenOnlyByItsMachine | undefined
              : RelationTarget<TM, N, K> extends SealedModels<TM, G, X>
                ? SealNested<TM, RelationTarget<TM, N, K>, D[K], G, X>
                : D[K];
      }
    : never;

type SealOne<TM extends TypeMapShape, N extends ModelName<TM>, D, G extends Registry<TM>, X extends ModelName<TM> = never> = D extends readonly (infer E)[]
    ? SealData<TM, N, E, G, X>[]
    : SealData<TM, N, D, G, X>;
type RequiresData<E> = E extends { data: unknown } ? (Partial<Pick<E, "data">> extends Pick<E, "data"> ? false : true) : false;
type SealDataKey<TM extends TypeMapShape, N extends ModelName<TM>, E, G extends Registry<TM>, X extends ModelName<TM> = never> = E extends unknown
    ? RequiresData<E> extends true
        ? { [K in keyof E]: K extends "data" ? SealOne<TM, N, E[K], G, X> : E[K] }
        : SealData<TM, N, E, G, X>
    : never;
type SealKeys<TM extends TypeMapShape, N extends ModelName<TM>, E, Keys extends PropertyKey, G extends Registry<TM>, X extends ModelName<TM> = never> = E extends unknown
    ? { [K in keyof E]: K extends Keys ? SealData<TM, N, E[K], G, X> : E[K] }
    : never;
type EachOf<V, F> = V extends readonly unknown[] ? F[] : F;

/** A nested relation write (`create`, `update`, `upsert`, …) into model `N`. */
type SealNested<TM extends TypeMapShape, N extends ModelName<TM>, V, G extends Registry<TM>, X extends ModelName<TM> = never> = V extends unknown
    ? {
          [Op in keyof V]: Op extends "create"
              ? SealOne<TM, N, V[Op], G, X>
              : Op extends "delete" | "deleteMany"
                ? N extends X
                    ? RemovedOnlyByItsMachine | undefined
                    : V[Op]
                : Op extends "update" | "updateMany" | "createMany"
                ? EachOf<V[Op], SealDataKey<TM, N, Elem<V[Op]>, G, X>>
                : Op extends "upsert" | "connectOrCreate"
                  ? EachOf<V[Op], SealKeys<TM, N, Elem<V[Op]>, "create" | "update", G, X>>
                  : V[Op];
      }
    : never;

/** The argument model `N`'s operation `Op` takes. */
export type ArgsOf<TM extends TypeMapShape, N extends ModelName<TM>, Op extends string> = Ops<TM, N> extends { [P in Op]: { args: infer A } } ? A : never;

type SealDataArg<TM extends TypeMapShape, N extends ModelName<TM>, A, G extends Registry<TM>, X extends ModelName<TM> = never> = A extends { data: infer D }
    ? Omit<A, "data"> & { data: SealOne<TM, N, D, G, X> }
    : A;
type SealUpsertArg<TM extends TypeMapShape, N extends ModelName<TM>, A, G extends Registry<TM>, X extends ModelName<TM> = never> = A extends { create: infer C; update: infer U }
    ? Omit<A, "create" | "update"> & { create: SealData<TM, N, C, G, X>; update: SealData<TM, N, U, G, X> }
    : A;

/** The argument each sealed write method of `N` takes under registries `G` and `X`. */
export type SealedWriteArgs<TM extends TypeMapShape, N extends ModelName<TM>, G extends Registry<TM>, X extends ModelName<TM> = never> = {
    create: SealDataArg<TM, N, ArgsOf<TM, N, "create">, G, X>;
    createMany: SealDataArg<TM, N, ArgsOf<TM, N, "createMany">, G, X>;
    update: SealDataArg<TM, N, ArgsOf<TM, N, "update">, G, X>;
    updateMany: SealDataArg<TM, N, ArgsOf<TM, N, "updateMany">, G, X>;
    upsert: SealUpsertArg<TM, N, ArgsOf<TM, N, "upsert">, G, X>;
};

type PrismaPromise<T> = runtime.Types.Public.PrismaPromise<T>;
type BatchPayload = { count: number };
type Returning<TM extends TypeMapShape, N extends ModelName<TM>, T, Op extends runtime.Types.Public.Operation> = PrismaPromise<
    runtime.Types.Result.GetResult<Payload<TM, N>, T, Op>
>;

/** Prisma's `SelectSubset`: the keys of `T` that `U` has, at every depth, refusing `select` beside `include` or `omit`. */
type SelectSubset<T, U> = StrictArgs<T, U> & (T extends { select: unknown; include: unknown }
    ? "Please either choose `select` or `include`."
    : T extends { select: unknown; omit: unknown }
      ? "Please either choose `select` or `omit`."
      : unknown);

type SealedWrites = "create" | "createMany" | "createManyAndReturn" | "update" | "updateMany" | "updateManyAndReturn" | "upsert";

/** The methods a removed model's delegate lacks. */
type Deletes<N extends string, X extends string> = N extends X ? "delete" | "deleteMany" : never;

/**
 * A delegate whose writes cannot set the fields `G` seals, and which cannot
 * delete when `N` is in `X`. The write methods are function-typed properties, which
 * TypeScript checks contravariantly, so a sealed delegate is not assignable to
 * Prisma's full one. The `…AndReturn` writes are absent.
 */
export type SealedDelegate<TM extends TypeMapShape, N extends ModelName<TM>, D, G extends Registry<TM>, X extends ModelName<TM> = never> = Omit<
    D,
    SealedWrites | Deletes<N, X>
> & {
    create: <T extends SealedWriteArgs<TM, N, G, X>["create"]>(args: SelectSubset<T, SealedWriteArgs<TM, N, G, X>["create"]>) => Returning<TM, N, T, "create">;
    createMany: <T extends SealedWriteArgs<TM, N, G, X>["createMany"]>(args: SelectSubset<T, SealedWriteArgs<TM, N, G, X>["createMany"]>) => PrismaPromise<BatchPayload>;
    update: <T extends SealedWriteArgs<TM, N, G, X>["update"]>(args: SelectSubset<T, SealedWriteArgs<TM, N, G, X>["update"]>) => Returning<TM, N, T, "update">;
    updateMany: <T extends SealedWriteArgs<TM, N, G, X>["updateMany"]>(args: SelectSubset<T, SealedWriteArgs<TM, N, G, X>["updateMany"]>) => PrismaPromise<BatchPayload>;
    upsert: <T extends SealedWriteArgs<TM, N, G, X>["upsert"]>(args: SelectSubset<T, SealedWriteArgs<TM, N, G, X>["upsert"]>) => Returning<TM, N, T, "upsert">;
};

type Seal<TM extends TypeMapShape, C, G extends Registry<TM>, X extends ModelName<TM> = never> = Omit<C, Uncapitalize<SealedModels<TM, G, X>> | "$extends"> & {
    [N in SealedModels<TM, G, X> as Uncapitalize<N>]: SealedDelegate<TM, N, C[Uncapitalize<N> & keyof C], G, X>;
};

type TransactionOptions<TM extends TypeMapShape> = { maxWait?: number; timeout?: number; isolationLevel?: TM["meta"]["txIsolationLevel"] };

/** Both forms of `$transaction`, the callback form handing over the sealed transaction client. */
export type SealedTransaction<TM extends TypeMapShape, Tx> = {
    <P extends PrismaPromise<unknown>[]>(arg: [...P], options?: TransactionOptions<TM>): Promise<runtime.Types.Utils.UnwrapTuple<P>>;
    <R>(fn: (tx: Tx) => Promise<R>, options?: TransactionOptions<TM>): Promise<R>;
};

/** Prisma's transaction client keeps `$transaction`, which would hand its callback the full client, so it is sealed too. */
export type SealedTxOf<TM extends TypeMapShape, Client, G extends Registry<TM>, X extends ModelName<TM> = never> = Omit<
    Seal<TM, Omit<Client, runtime.ITXClientDenyList>, G, X>,
    "$transaction"
> & {
    $transaction: SealedTransaction<TM, SealedTxOf<TM, Client, G, X>>;
};
export type SealedClientOf<TM extends TypeMapShape, Client, G extends Registry<TM>, X extends ModelName<TM> = never> = Omit<Seal<TM, Client, G, X>, "$transaction"> & {
    $transaction: SealedTransaction<TM, SealedTxOf<TM, Client, G, X>>;
};
