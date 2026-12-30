/**
 * The app's machines on `@checkin/lifecycle`'s engine: its types over the app's
 * generated client, its functions taking the app's clients, and the app's
 * `auditLog` as every machine's audit writer.
 */
import * as lifecycle from "@checkin/lifecycle";
import type { AuditAction, Prisma } from "@/generated/prisma/client";
import { recordAudit, type AuditActor } from "@/lib/auditActor";
import type { DbClient, TxClient } from "@/lib/db-client";
import type { ModelName, SealedClient, SealedTx, Scalars } from "./sealed";

export { stepTransitionsOf, transitionsOf, type Applied, type EventSpec, type KeyOf, type Origin, type StepEvent, type StepsApplied } from "@checkin/lifecycle";

type TM = Prisma.TypeMap;

/** An audit row's change, as a caller words it. The action defaults to the move's own. */
export type AuditShape = { action?: AuditAction; oldData?: Prisma.InputJsonValue; newData?: Prisma.InputJsonValue };

/** The app's client as the engine sees it. */
type App = { typeMap: TM; tx: TxClient; actor: AuditActor; audit: Record<string, Prisma.InputJsonValue>; record: AuditShape };

/** The app's machines key on integer ids, so an audit row's entity is one. */
function appEntity(entity: number | string): number {
    if (typeof entity !== "number") throw new Error(`An app machine's row key is an integer id, not "${entity}".`);
    return entity;
}

/**
 * Writes a move to the app's `auditLog`: the caller's wording, or the engine's own
 * row of the state left and entered with the reason and extra fields.
 */
function recordMove(tx: TxClient, move: lifecycle.Move<App>) {
    const shape: AuditShape = move.record ?? { oldData: { status: move.from }, newData: { ...move.audit, status: move.to, reason: move.reason } };
    return recordAudit(tx, move.actor, {
        ...shape,
        action: shape.action ?? (move.to === null ? "DELETE" : "EDIT"),
        tableName: move.model,
        affectedEntityId: appEntity(move.entity),
        secondaryAffectedEntity: move.secondary,
    });
}

export type MachineModel = lifecycle.MachineModel<TM>;
type StatusOf<N extends MachineModel> = lifecycle.StatusOf<TM, N>;
export type IntColumn<N extends ModelName> = lifecycle.IntColumn<TM, N>;
export type MachineRow<N extends ModelName, K extends IntColumn<N>> = lifecycle.MachineRow<TM, N, K>;
export type OnEnter<N extends ModelName, K extends IntColumn<N>> = lifecycle.OnEnter<App, N, K>;
export type Machine<N extends MachineModel, S extends StatusOf<N>, E extends string, K extends IntColumn<N> = never> = lifecycle.Machine<App, N, S, E, K>;
export type AllStates<N extends MachineModel, S extends string> = lifecycle.AllStates<TM, N, S>;
export type MachineData<N extends MachineModel, O extends "create" | "updateMany"> = lifecycle.MachineData<TM, N, O>;
export type WhereOf<N extends ModelName> = lifecycle.WhereOf<TM, N>;
export type AuditChoice<Row> = lifecycle.AuditChoice<App, Row>;
export type ApplyOptions<N extends MachineModel> = lifecycle.ApplyOptions<App, N>;
export type Step<N extends ModelName> = lifecycle.Step<TM, N>;
export type Creation<N extends ModelName, S extends string, Col extends keyof Scalars<N>> = lifecycle.Creation<TM, N, S, Col>;
export type Removal<N extends ModelName, S extends string> = lifecycle.Removal<TM, N, S>;
export type StepMachine<
    N extends MachineModel,
    S extends string,
    Col extends keyof Scalars<N> & string,
    KC extends IntColumn<N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
> = lifecycle.StepMachine<App, N, S, Col, KC, St, E, Cr, R>;
export type StepApplyOptions<N extends MachineModel, Col extends keyof Scalars<N> & string> = lifecycle.StepApplyOptions<App, N, Col>;
export type RemoveOptions<N extends MachineModel> = lifecycle.RemoveOptions<App, N>;

/** Any client the engine accepts: Prisma's, or the sealed one the app holds. */
export type EngineClient = DbClient | SealedClient | SealedTx;

/**
 * Declares a machine; the identity function apart from its audit writer, there to
 * infer its states and events. Only `states` infers the state union, so a machine
 * that leaves out a value of its status enum does not compile, even when an event
 * names it.
 */
export function defineMachine<N extends MachineModel, const S extends StatusOf<N>, const E extends string, K extends IntColumn<N> = never>(
    machine: lifecycle.MachineDeclaration<App, N, NoInfer<S>, E, K> & { readonly states: readonly S[] & AllStates<N, S> },
): Machine<N, S, E, K> {
    return { ...machine, audit: recordMove };
}

/**
 * Declares a step machine on `model`; the identity function apart from its audit
 * writer, there to infer its names. Curried so the model is fixed before the
 * filters and writes are typed against it. `statuses` must list every value of
 * the model's status enum.
 */
export function defineStepMachine<N extends MachineModel>(model: N) {
    return function <
        const S extends string,
        const Col extends keyof Scalars<N> & string,
        const KC extends IntColumn<N>,
        const St extends string,
        const E extends string,
        const Cr extends string,
        const R extends string,
        const T extends StatusOf<N>,
    >(
        machine: Omit<StepMachine<N, NoInfer<S>, Col, KC, St, E, Cr, R>, "model" | "audit"> & {
            readonly states: readonly S[];
            readonly statuses: readonly T[] & AllStates<N, T>;
        },
    ): StepMachine<N, S, Col, KC, St, E, Cr, R> {
        return { ...machine, model, audit: recordMove };
    };
}

/** {@link lifecycle.apply} on the app's clients. */
export function apply<N extends MachineModel, S extends StatusOf<N>, E extends string, K extends IntColumn<N>>(
    db: EngineClient,
    machine: Machine<N, S, E, K>,
    row: lifecycle.RowKey<TM, N, "id">,
    event: NoInfer<E>,
    opts: ApplyOptions<N>,
): Promise<lifecycle.Applied<S>> {
    return lifecycle.apply<App, N, S, E, K, "status", "id", never, never>(db, machine, row, event, opts);
}

/** {@link lifecycle.create} on the app's clients. */
export function create<N extends MachineModel, S extends StatusOf<N>, E extends string, K extends IntColumn<N>>(
    db: EngineClient,
    machine: Machine<N, S, E, K>,
    data: MachineData<N, "create">,
): Promise<lifecycle.RowKey<TM, N, "id">> {
    return lifecycle.create<App, N, S, E, K, "status", "id", never, never>(db, machine, data);
}

/** {@link lifecycle.applySteps} on the app's clients. */
export function applySteps<
    N extends MachineModel,
    S extends string,
    Col extends keyof Scalars<N> & string,
    KC extends IntColumn<N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(
    db: EngineClient,
    machine: StepMachine<N, S, Col, KC, St, E, Cr, R>,
    key: lifecycle.KeyOf<KC>,
    event: NoInfer<E>,
    opts: StepApplyOptions<N, Col>,
): Promise<lifecycle.StepsApplied<S, St>> {
    return lifecycle.applySteps(db, machine, key, event, opts);
}

/** {@link lifecycle.createAs} on the app's clients. */
export function createAs<
    N extends MachineModel,
    S extends string,
    Col extends keyof Scalars<N> & string,
    KC extends IntColumn<N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(
    db: EngineClient,
    machine: StepMachine<N, S, Col, KC, St, E, Cr, R>,
    creation: NoInfer<Cr>,
    data: lifecycle.StepCreateData<TM, N, Col>,
): Promise<Scalars<N>> {
    return lifecycle.createAs(db, machine, creation, data);
}

/** {@link lifecycle.remove} on the app's clients. */
export function remove<
    N extends MachineModel,
    S extends string,
    Col extends keyof Scalars<N> & string,
    KC extends IntColumn<N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(
    db: EngineClient,
    machine: StepMachine<N, S, Col, KC, St, E, Cr, R>,
    key: lifecycle.KeyOf<KC>,
    removal: NoInfer<R>,
    opts: RemoveOptions<N>,
): Promise<{ row: Scalars<N>; from: S | null }> {
    return lifecycle.remove(db, machine, key, removal, opts);
}

/** Models with both a generated status column `D` and a stored one `L`. */
export type TrackModel<D extends string, L extends string> = lifecycle.MachineModel<TM, D> & lifecycle.MachineModel<TM, L>;
export type DateColumn<N extends ModelName> = lifecycle.DateColumn<TM, N>;
export type TrackOnEnter = lifecycle.TrackOnEnter<App>;
export type TrackMachine<
    N extends TrackModel<D, L>,
    S extends lifecycle.StatusOf<TM, N, D>,
    Col extends keyof Scalars<N> & string,
    E extends string,
    D extends string,
    L extends string,
    St extends DateColumn<N>,
    K extends IntColumn<N> = never,
> = lifecycle.TrackMachine<App, N, S, Col, E, D, L, St, K>;
export type TrackApplyOptions<N extends ModelName, Col extends string, Engine extends string> = lifecycle.TrackApplyOptions<App, N, Col, Engine>;

/**
 * Declares a track machine; the identity function apart from its audit writer,
 * there to infer its names. `states` must list every value of the derived
 * column's enum.
 */
export function defineTrackMachine<
    N extends TrackModel<D, L>,
    const D extends string,
    const L extends string,
    const S extends lifecycle.StatusOf<TM, N, D>,
    const Col extends keyof Scalars<N> & string,
    const E extends string,
    const St extends DateColumn<N>,
    K extends IntColumn<N> = never,
>(
    machine: Omit<TrackMachine<N, NoInfer<S>, Col, E, D, L, St, K>, "audit"> & { readonly states: readonly S[] & lifecycle.AllStates<TM, N, S, D> },
): TrackMachine<N, S, Col, E, D, L, St, K> {
    return { ...machine, audit: recordMove };
}

/** {@link lifecycle.applyTrack} on the app's clients. */
export function applyTrack<
    N extends TrackModel<D, L>,
    S extends lifecycle.StatusOf<TM, N, D>,
    Col extends keyof Scalars<N> & string,
    E extends string,
    D extends string,
    L extends string,
    St extends DateColumn<N>,
    K extends IntColumn<N>,
>(
    db: EngineClient,
    machine: TrackMachine<N, S, Col, E, D, L, St, K>,
    key: lifecycle.KeyOf<"id">,
    event: NoInfer<E>,
    opts: TrackApplyOptions<N, Col, D | L | St>,
): Promise<lifecycle.Applied<S>> {
    return lifecycle.applyTrack(db, machine, key, event, opts);
}

/** {@link lifecycle.ownedDelegate} on the app's clients, with Prisma's own types for model `N`. */
export function ownedDelegate<N extends ModelName>(db: EngineClient, model: N) {
    return lifecycle.ownedDelegate<Prisma.TransactionClient, N>(db, model);
}
