/**
 * The sealed client type: the Prisma client with each state machine's columns
 * removed from the data of every model write method, nested writes included. A
 * machine's columns are written only by the engine in `./machine.ts`;
 * anywhere else, setting one through a model method is a compile error naming
 * {@link WrittenOnlyByItsMachine}. A model in {@link Removed} has no `delete` or
 * `deleteMany`, and a nested delete of its rows takes only
 * {@link RemovedOnlyByItsMachine}: its rows are deleted only by `remove`. `$extends`, which would return a client with
 * Prisma's full delegates, is absent. Raw SQL (`$executeRaw`, `$executeRawUnsafe`)
 * keeps Prisma's types and can still write one.
 *
 * Type-only. The registry {@link Governed} names each machine's columns. A
 * model from which no chain of nested writes reaches a governed or removed model
 * keeps Prisma's own delegate unchanged.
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
export type Governed = { OrgMembership: "status"; ProgramParticipant: "status" | "inventoryHeldAt" | "isPaymentPlanRequested" | "paymentPlanDeniedAt" | "feeHelpRequest" };

/** The models whose rows only their machine's `remove` deletes. */
export type Removed = "ProgramParticipant";

declare const sealed: unique symbol;
/** What a sealed column accepts outside its machine: nothing a caller can construct. */
export type WrittenOnlyByItsMachine = { readonly [sealed]: true };
declare const removed: unique symbol;
/** What a nested delete of a removed model's rows accepts: nothing a caller can construct. */
export type RemovedOnlyByItsMachine = { readonly [removed]: true };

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
 * The models whose writes `G` and `X` change: each governed or removed model, and
 * each model from which a chain of nested relation writes reaches one.
 */
export type SealedModels<G extends Registry, X extends ModelName = never> = [(keyof G & ModelName) | X] extends [never]
    ? never
    : Closure<(keyof G & ModelName) | X>;

/** The columns of `N` that `G` gives to a machine. */
export type OwnColumns<N extends ModelName, G extends Registry> = N extends keyof G ? NonNullable<G[N]> : never;

/**
 * Write data for model `N` with every machine column `G` names typed as the
 * brand, at this level and in every nested write through a relation that leads
 * to a sealed model, where a nested delete of a model in `X` takes only its own
 * brand. Distributes over the arms of Prisma's data unions.
 */
export type SealData<N extends ModelName, D, G extends Registry, X extends ModelName = never> = D extends unknown
    ? {
          [K in keyof D]: K extends OwnColumns<N, G>
              ? WrittenOnlyByItsMachine | undefined
              : RelationTarget<N, K> extends SealedModels<G, X>
                ? SealNested<RelationTarget<N, K>, D[K], G, X>
                : D[K];
      }
    : never;

type SealOne<N extends ModelName, D, G extends Registry, X extends ModelName = never> = D extends readonly (infer E)[] ? SealData<N, E, G, X>[] : SealData<N, D, G, X>;
type RequiresData<E> = E extends { data: unknown } ? (Partial<Pick<E, "data">> extends Pick<E, "data"> ? false : true) : false;
type SealDataKey<N extends ModelName, E, G extends Registry, X extends ModelName = never> = E extends unknown
    ? RequiresData<E> extends true
        ? { [K in keyof E]: K extends "data" ? SealOne<N, E[K], G, X> : E[K] }
        : SealData<N, E, G, X>
    : never;
type SealKeys<N extends ModelName, E, Keys extends PropertyKey, G extends Registry, X extends ModelName = never> = E extends unknown
    ? { [K in keyof E]: K extends Keys ? SealData<N, E[K], G, X> : E[K] }
    : never;
type EachOf<V, F> = V extends readonly unknown[] ? F[] : F;

/** A nested relation write (`create`, `update`, `upsert`, …) into model `N`. */
type SealNested<N extends ModelName, V, G extends Registry, X extends ModelName = never> = V extends unknown
    ? {
          [Op in keyof V]: Op extends "create"
              ? SealOne<N, V[Op], G, X>
              : Op extends "delete" | "deleteMany"
                ? N extends X
                    ? RemovedOnlyByItsMachine | undefined
                    : V[Op]
                : Op extends "update" | "updateMany" | "createMany"
                ? EachOf<V[Op], SealDataKey<N, Elem<V[Op]>, G, X>>
                : Op extends "upsert" | "connectOrCreate"
                  ? EachOf<V[Op], SealKeys<N, Elem<V[Op]>, "create" | "update", G, X>>
                  : V[Op];
      }
    : never;

type ArgsOf<N extends ModelName, Op extends keyof Ops<N>> = Ops<N>[Op] extends { args: infer A } ? A : never;

type SealDataArg<N extends ModelName, A, G extends Registry, X extends ModelName = never> = A extends { data: infer D } ? Omit<A, "data"> & { data: SealOne<N, D, G, X> } : A;
type SealUpsertArg<N extends ModelName, A, G extends Registry, X extends ModelName = never> = A extends { create: infer C; update: infer U }
    ? Omit<A, "create" | "update"> & { create: SealData<N, C, G, X>; update: SealData<N, U, G, X> }
    : A;

/** The argument each sealed write method of `N` takes under registries `G` and `X`. */
export type SealedWriteArgs<N extends ModelName, G extends Registry, X extends ModelName = never> = {
    create: SealDataArg<N, ArgsOf<N, "create">, G, X>;
    createMany: SealDataArg<N, ArgsOf<N, "createMany">, G, X>;
    update: SealDataArg<N, ArgsOf<N, "update">, G, X>;
    updateMany: SealDataArg<N, ArgsOf<N, "updateMany">, G, X>;
    upsert: SealUpsertArg<N, ArgsOf<N, "upsert">, G, X>;
};

type Returning<N extends ModelName, T, Op extends runtime.Types.Public.Operation> =
    Prisma.PrismaPromise<runtime.Types.Result.GetResult<Payload<N>, T, Op>>;

type SealedWrites = "create" | "createMany" | "createManyAndReturn" | "update" | "updateMany" | "updateManyAndReturn" | "upsert";

/** The methods a removed model's delegate lacks. */
type Deletes<N extends ModelName, X extends ModelName> = N extends X ? "delete" | "deleteMany" : never;

/**
 * A delegate whose writes cannot set the machine columns of `G`, and which cannot
 * delete when `N` is in `X`. The write methods are function-typed properties, which
 * TypeScript checks contravariantly, so a sealed delegate is not assignable to
 * Prisma's full one. The `…AndReturn` writes are absent.
 */
export type SealedDelegate<N extends ModelName, D, G extends Registry, X extends ModelName = never> = Omit<D, SealedWrites | Deletes<N, X>> & {
    create: <T extends SealedWriteArgs<N, G, X>["create"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G, X>["create"]>) => Returning<N, T, "create">;
    createMany: <T extends SealedWriteArgs<N, G, X>["createMany"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G, X>["createMany"]>) => Prisma.PrismaPromise<Prisma.BatchPayload>;
    update: <T extends SealedWriteArgs<N, G, X>["update"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G, X>["update"]>) => Returning<N, T, "update">;
    updateMany: <T extends SealedWriteArgs<N, G, X>["updateMany"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G, X>["updateMany"]>) => Prisma.PrismaPromise<Prisma.BatchPayload>;
    upsert: <T extends SealedWriteArgs<N, G, X>["upsert"]>(args: Prisma.SelectSubset<T, SealedWriteArgs<N, G, X>["upsert"]>) => Returning<N, T, "upsert">;
};

type Seal<C, G extends Registry, X extends ModelName = never> = Omit<C, Uncapitalize<SealedModels<G, X>> | "$extends"> & {
    [N in SealedModels<G, X> as Uncapitalize<N>]: SealedDelegate<N, C[Uncapitalize<N> & keyof C], G, X>;
};

type TransactionOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };

/** Both forms of `$transaction`, the callback form handing over the sealed transaction client. */
export type SealedTransaction<Tx> = {
    <P extends Prisma.PrismaPromise<unknown>[]>(arg: [...P], options?: TransactionOptions): Promise<runtime.Types.Utils.UnwrapTuple<P>>;
    <R>(fn: (tx: Tx) => Promise<R>, options?: TransactionOptions): Promise<R>;
};

/** Prisma's transaction client keeps `$transaction`, which would hand its callback the full client, so it is sealed too. */
export type SealedTxOf<G extends Registry, X extends ModelName = never> = Omit<Seal<Prisma.TransactionClient, G, X>, "$transaction"> & {
    $transaction: SealedTransaction<SealedTxOf<G, X>>;
};
export type SealedClientOf<G extends Registry, X extends ModelName = never> = Omit<Seal<PrismaClient, G, X>, "$transaction"> & {
    $transaction: SealedTransaction<SealedTxOf<G, X>>;
};

/** The transaction client sealed by {@link Governed} and {@link Removed}. */
export type SealedTx = SealedTxOf<Governed, Removed>;
/** The root client sealed by {@link Governed} and {@link Removed}. */
export type SealedClient = SealedClientOf<Governed, Removed>;
