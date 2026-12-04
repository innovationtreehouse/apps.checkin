/**
 * The state-machine engine. A machine declares its events (the states each
 * leaves from, the state it lands in, who performs it); its transition table is
 * derived from them. `apply` is the one runtime writer of a machine's `status`:
 * a compare-and-set from the event's source states and the audit row, in one
 * transaction. The caller keeps every reason a move is allowed now (roles,
 * conflict-of-interest checks, locks taken before the read).
 *
 * Prisma is `import type` only, so a machine definition stays importable from
 * pages and the artifact generator; the engine takes the client as a parameter.
 */
import type { Prisma } from "@/generated/prisma/client";
import { recordAudit, type AuditActor } from "@/lib/auditActor";
import { withTx, type DbClient, type TxClient } from "@/lib/db-client";
import type { ModelName, Scalars, SealedClient, SealedTx } from "./sealed";
import { fromStatusWhere } from "./stateSet";
import type { Transition } from "./transitions";

/** Models with a string-valued `status` column, the column a machine moves. */
export type MachineModel = {
    [N in ModelName]: "status" extends keyof Scalars<N> ? (Scalars<N>["status"] extends string ? N : never) : never;
}[ModelName];

type StatusOf<N extends MachineModel> = Scalars<N>["status"] & string;

/** Integer columns of `N`, one of which a machine may name to go on its audit rows and hooks. */
export type IntColumn<N extends ModelName> = {
    [P in keyof Scalars<N>]: Scalars<N>[P] extends number ? P : never;
}[keyof Scalars<N>] & string;

export type EventSpec<S extends string> = {
    readonly from: readonly S[];
    readonly to: S;
    /** Who performs it, e.g. "board" or "system". */
    readonly actor: string;
};

/** The row an on-enter hook is handed: its id and the machine's secondary column. */
export type MachineRow<N extends ModelName, K extends IntColumn<N>> = { id: number } & { [P in K]: Scalars<N>[P] };

export type OnEnter<N extends ModelName, K extends IntColumn<N>> = (tx: TxClient, row: MachineRow<N, K>, actor: AuditActor) => Promise<void>;

export type Machine<N extends MachineModel, S extends StatusOf<N>, E extends string, K extends IntColumn<N> = never> = {
    readonly model: N;
    readonly states: readonly S[];
    /** The state `create` makes a row in. */
    readonly create: { readonly to: S; readonly actor: string };
    readonly events: { readonly [Name in E]: EventSpec<S> };
    /** A column of the row recorded as the audit row's secondary entity and passed to hooks. */
    readonly secondary?: K;
    /** Runs in the move's transaction after the audit row, on a move into the state. */
    readonly onEnter?: { readonly [State in S]?: OnEnter<N, K> };
};

/** The pseudo-state a row is in before `create`. */
export type Origin = "∅";

/** The states list a machine must give: every value of its model's status enum. */
export type AllStates<N extends MachineModel, S extends string> = [Exclude<StatusOf<N>, S>] extends [never]
    ? readonly S[]
    : { readonly missingStates: Exclude<StatusOf<N>, S> };

/**
 * Declares a machine; the identity function, there to infer its states and
 * events. Only `states` infers the state union, so a machine that leaves out a
 * value of its status enum does not compile, even when an event names it.
 */
export function defineMachine<N extends MachineModel, const S extends StatusOf<N>, const E extends string, K extends IntColumn<N> = never>(
    machine: Machine<N, NoInfer<S>, E, K> & { readonly states: readonly S[] & AllStates<N, S> },
): Machine<N, S, E, K> {
    return machine;
}

/**
 * The transition table a machine's events imply: one edge per source state of
 * each event, plus the create edge. A source equal to its event's destination is
 * a no-op, not an edge.
 */
export function transitionsOf<N extends MachineModel, S extends StatusOf<N>, E extends string, K extends IntColumn<N>>(
    machine: Machine<N, S, E, K>,
): Transition<S | Origin, E | "create">[] {
    const edges: Transition<S | Origin, E | "create">[] = [
        { from: "∅", to: machine.create.to, event: "create", actor: machine.create.actor, guardSite: "create" },
    ];
    for (const event of Object.keys(machine.events) as E[]) {
        const { from, to, actor } = machine.events[event];
        for (const source of from) {
            if (source !== to) edges.push({ from: source, to, event, actor, guardSite: event });
        }
    }
    return edges;
}

type Op = "create" | "updateMany";
type ArgsOf<N extends ModelName, O extends Op> = Prisma.TypeMap["model"][N]["operations"][O] extends { args: infer A } ? A : never;
type DataOf<N extends ModelName, O extends Op> = ArgsOf<N, O> extends { data: infer D } ? D : never;

type WithoutStatus<D> = D extends unknown ? Omit<D, "status"> & { status?: undefined } : never;

/** Write data for a machine's row, without the `status` the engine sets. */
export type MachineData<N extends MachineModel, O extends Op> = WithoutStatus<Exclude<DataOf<N, O>, readonly unknown[]>>;

export type ApplyOptions<N extends MachineModel> = {
    actor: AuditActor;
    reason: string;
    /** Further compare-and-set conditions, e.g. `{ paidAt: null }`. */
    where?: ArgsOf<N, "updateMany"> extends { where?: infer W } ? W : never;
    /** Columns the machine does not own, written in the same statement as the move. */
    with?: MachineData<N, "updateMany">;
    /** Extra fields for the audit row's newData. */
    audit?: Record<string, Prisma.InputJsonValue>;
};

/**
 * What `apply` did. `moved: false` is the no-op: the row was already at the
 * destination, so nothing was written and `opts.where` was not checked.
 */
export type Applied<S extends string> = { applied: true; moved: boolean; from: S; to: S } | { applied: false; at: S | null };

/** Any client the engine accepts: Prisma's, or the sealed one the app holds. */
export type EngineClient = DbClient | SealedClient | SealedTx;

/** The operations the engine runs on a machine's table, typed for any model. */
type MachineTable = {
    findUnique(args: { where: { id: number }; select: Record<string, true> }): Promise<Record<string, unknown> | null>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    create(args: { data: Record<string, unknown>; select: { id: true } }): Promise<{ id: number }>;
};

/**
 * Runs `fn` in a transaction on `db` with the delegate for `model`. The only
 * place the engine leaves the sealed types: a sealed client's writes cannot set
 * a machine column, and Prisma's delegates are typed per model, so reaching one
 * by a model name held in a type parameter takes a cast. Prisma names every
 * delegate after its model with a lower-case first letter.
 */
function withTable<T>(db: EngineClient, model: ModelName, fn: (tx: TxClient, table: MachineTable) => Promise<T>): Promise<T> {
    const key = model.charAt(0).toLowerCase() + model.slice(1);
    return withTx(db as unknown as DbClient, (tx) => fn(tx, (tx as unknown as Record<string, MachineTable>)[key]));
}

/** The state of a row the engine read, or null when there is no row. */
function stateOf<S extends string>(machine: { states: readonly S[] }, row: Record<string, unknown> | null): S | null {
    return machine.states.find((state) => state === row?.status) ?? null;
}

/**
 * Moves row `id` by `event`, inside one transaction (a savepoint when `db` is
 * already one). Refuses, with the state it found, only when the row is not in
 * one of the event's source states or a concurrent write won the compare-and-set.
 * A row already at the destination is a successful no-op (`moved: false`):
 * nothing is written, `opts.where` is not checked and no hook runs.
 */
export async function apply<N extends MachineModel, S extends StatusOf<N>, E extends string, K extends IntColumn<N>>(
    db: EngineClient,
    machine: Machine<N, S, E, K>,
    id: number,
    event: NoInfer<E>,
    opts: ApplyOptions<N>,
): Promise<Applied<S>> {
    const spec: EventSpec<S> | undefined = machine.events[event];
    if (!spec) throw new Error(`${machine.model} has no event "${event}"`);
    const { from, to } = spec;
    const secondary = machine.secondary;
    return withTable(db, machine.model, async (tx, table) => {
        const select: Record<string, true> = secondary ? { status: true, [secondary]: true } : { status: true };
        const row = await table.findUnique({ where: { id }, select });
        const at = stateOf(machine, row);
        if (at === null || !from.includes(at)) return { applied: false, at };
        if (at === to) return { applied: true, moved: false, from: at, to };

        const { count } = await table.updateMany({
            where: { id, ...fromStatusWhere<Record<string, unknown>>([at]), AND: [opts.where ?? {}] },
            data: { ...opts.with, status: to },
        });
        if (count !== 1) {
            const now = await table.findUnique({ where: { id }, select: { status: true } });
            return { applied: false, at: stateOf(machine, now) };
        }

        const secondaryId = secondary && row ? Number(row[secondary]) : null;
        await recordAudit(tx, opts.actor, {
            action: "EDIT",
            tableName: machine.model,
            affectedEntityId: id,
            secondaryAffectedEntity: secondaryId,
            oldData: { status: at },
            newData: { ...opts.audit, status: to, reason: opts.reason },
        });
        const hook = machine.onEnter?.[to];
        if (hook) {
            const hookRow = (secondary ? { id, [secondary]: secondaryId } : { id }) as MachineRow<N, K>;
            await hook(tx, hookRow, opts.actor);
        }
        return { applied: true, moved: true, from: at, to };
    });
}

/** Creates a row of the machine's model in its create state. Writes no audit row. */
export function create<N extends MachineModel, S extends StatusOf<N>, E extends string, K extends IntColumn<N>>(
    db: EngineClient,
    machine: Machine<N, S, E, K>,
    data: MachineData<N, "create">,
): Promise<{ id: number }> {
    return withTable(db, machine.model, (_tx, table) =>
        table.create({ data: { ...data, status: machine.create.to }, select: { id: true } }),
    );
}
