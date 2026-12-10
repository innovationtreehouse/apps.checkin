/**
 * The state-machine engine. A machine declares its events (the states each
 * leaves from, the state it lands in, who performs it); its transition table is
 * derived from them. `apply` is the one runtime writer of a machine's `status`:
 * a compare-and-set from the event's source states and the audit row, in one
 * transaction. A step machine, whose state spans several columns, moves by
 * `applySteps`, is created by `createAs` and deleted by `remove`. The caller keeps
 * every reason a move is allowed now (roles, conflict-of-interest checks, locks
 * taken before the read).
 *
 * Prisma is `import type` only, so a machine definition stays importable from
 * pages and the artifact generator; the engine takes the client as a parameter.
 */
import type { AuditAction, Prisma } from "@/generated/prisma/client";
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

/** A filter on model `N`'s rows, as its bulk writes take it. */
export type WhereOf<N extends ModelName> = ArgsOf<N, "updateMany"> extends { where?: infer W } ? W : never;

/** An audit row's change, as a caller words it. The action defaults to the move's own. */
export type AuditShape = { action?: AuditAction; oldData?: Prisma.InputJsonValue; newData?: Prisma.InputJsonValue };

/**
 * How a move is audited, and as whom. With `reason`, the engine writes its own row:
 * the state left and entered, the reason, and `audit`'s extra fields. With `record`,
 * it writes the row a function returns for the row as the move left it (the deleted
 * row, for `remove`), or, for "none", no row; a "none" move names an actor only for
 * an on-enter hook.
 */
export type AuditChoice<Row> =
    | { actor: AuditActor; reason: string; audit?: Record<string, Prisma.InputJsonValue>; record?: undefined }
    | { actor: AuditActor; record: (row: Row) => AuditShape; reason?: undefined; audit?: undefined }
    | { actor?: AuditActor; record: "none"; reason?: undefined; audit?: undefined };

export type ApplyOptions<N extends MachineModel> = {
    /** Further compare-and-set conditions, e.g. `{ paidAt: null }`. */
    where?: WhereOf<N>;
    /** Columns the machine does not own, written in the same statement as the move. */
    with?: MachineData<N, "updateMany">;
} & AuditChoice<Scalars<N>>;

/**
 * What `apply` did. `moved: false` is the no-op: the row was already at the
 * destination, so nothing was written and `opts.where` was not checked.
 */
export type Applied<S extends string> = { applied: true; moved: boolean; from: S; to: S } | { applied: false; at: S | null };

/** Any client the engine accepts: Prisma's, or the sealed one the app holds. */
export type EngineClient = DbClient | SealedClient | SealedTx;

/** The operations the engine runs on a machine's table, whose full row is `Row`. */
type MachineTable<Row> = {
    findUnique(args: { where: { id: number }; select: Record<string, true> }): Promise<Record<string, unknown> | null>;
    findFirst(args: { where: Record<string, unknown> }): Promise<Row | null>;
    updateMany(args: { where: Record<string, unknown>; data: object }): Promise<{ count: number }>;
    create(args: { data: object; select: { id: true } }): Promise<{ id: number }>;
    create(args: { data: object }): Promise<Row>;
    delete(args: { where: Record<string, unknown> }): Promise<Row>;
};

/**
 * Runs `fn` in a transaction on `db` with the delegate for `model`. The only
 * place the engine leaves the sealed types: a sealed client's writes cannot set
 * a machine column, and Prisma's delegates are typed per model, so reaching one
 * by a model name held in a type parameter takes a cast. Prisma names every
 * delegate after its model with a lower-case first letter.
 */
function withTable<N extends ModelName, T>(db: EngineClient, model: N, fn: (tx: TxClient, table: MachineTable<Scalars<N>>) => Promise<T>): Promise<T> {
    const key = model.charAt(0).toLowerCase() + model.slice(1);
    return withTx(db as unknown as DbClient, (tx) => fn(tx, (tx as unknown as Record<string, MachineTable<Scalars<N>>>)[key]));
}

/**
 * The audit row `opts` asks for and its actor, or null for none: the engine's own,
 * from the state left and the state entered (null for a deleted row), or the
 * caller's, for the row `reread` returns as the move left it.
 */
async function auditEntry<Row>(
    opts: AuditChoice<Row>,
    from: string | null,
    to: string | null,
    reread: () => Promise<Row | null>,
): Promise<{ actor: AuditActor; shape: AuditShape } | null> {
    if (opts.record === "none") return null;
    if (opts.record === undefined) return { actor: opts.actor, shape: { oldData: { status: from }, newData: { ...opts.audit, status: to, reason: opts.reason } } };
    const row = await reread();
    if (!row) throw new Error("The moved row is gone from its own transaction.");
    return { actor: opts.actor, shape: opts.record(row) };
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
        const entry = await auditEntry(opts, at, to, () => table.findFirst({ where: { id } }));
        if (entry) {
            await recordAudit(tx, entry.actor, {
                ...entry.shape,
                action: entry.shape.action ?? "EDIT",
                tableName: machine.model,
                affectedEntityId: id,
                secondaryAffectedEntity: secondaryId,
            });
        }
        const hook = machine.onEnter?.[to];
        if (hook) {
            if (!opts.actor) throw new Error(`${machine.model} runs a hook on entering ${to}, so the move needs an actor.`);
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

/** A machine's state columns, as the engine reads them to name the state. */
type Columns<N extends ModelName, Col extends keyof Scalars<N>> = Pick<Scalars<N>, Col>;

/** Write data for model `N` as Prisma takes it, one row at a time. */
type FullData<N extends ModelName, O extends Op> = Exclude<DataOf<N, O>, readonly unknown[]> & object;
type WithoutColumns<D, Col extends PropertyKey> = D extends unknown ? Omit<D, Col> & { [P in Col]?: undefined } : never;

/** One compare-and-set of a step machine: the rows it may take, and the state columns it writes. */
export type Step<N extends ModelName> = {
    readonly where: WhereOf<N>;
    readonly data: (now: Date) => FullData<N, "updateMany">;
};

/** An event of a step machine: its steps, run in order, and the named states it leaves from and lands in. */
export type StepEvent<S extends string, St extends string> = {
    readonly from: readonly S[];
    readonly to: S;
    readonly actor: string;
    readonly steps: readonly St[];
    /** The step whose match means the event took the row; the last step unless named. */
    readonly admittedBy?: St;
};

/** A way a row of a step machine is created: the state it starts in and the state columns that make it so. */
export type Creation<N extends ModelName, S extends string, Col extends keyof Scalars<N>> = {
    readonly to: S;
    readonly actor: string;
    readonly data: (now: Date) => Partial<Columns<N, Col>>;
};

/** A way a row of a step machine is deleted: the rows it may take, and the named states they are in. */
export type Removal<N extends ModelName, S extends string> = {
    readonly from: readonly S[];
    readonly actor: string;
    readonly where: WhereOf<N>;
};

/**
 * A machine whose state spans several columns. `classify` names the state of a
 * row from its `columns`; each event is a sequence of compare-and-set steps, and
 * the admitting step's filter, not `from`, decides whether the event takes a
 * row. `checkAdmission` in `./admission.ts` holds the two to the same states.
 */
export type StepMachine<
    N extends MachineModel,
    S extends string,
    Col extends keyof Scalars<N> & string,
    KC extends IntColumn<N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
> = {
    readonly model: N;
    /** The columns of the model's primary key. */
    readonly key: readonly KC[];
    /** The key column recorded as the audit row's entity, and the one recorded as its secondary entity. */
    readonly entity: KC;
    readonly secondary?: KC;
    readonly columns: readonly Col[];
    /** Every value of the model's status enum. */
    readonly statuses: readonly StatusOf<N>[];
    readonly states: readonly S[];
    /** The named state of a row, or null for a row no state describes. */
    readonly classify: (row: Columns<N, Col>) => S | null;
    readonly creates: { readonly [Name in Cr]: Creation<N, S, Col> };
    readonly steps: { readonly [Name in St]: Step<N> };
    readonly events: { readonly [Name in E]: StepEvent<S, St> };
    readonly removals: { readonly [Name in R]: Removal<N, S> };
};

/**
 * Declares a step machine on `model`; the identity function, there to infer its
 * names. Curried so the model is fixed before the filters and writes are typed
 * against it. `statuses` must list every value of the model's status enum.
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
        machine: Omit<StepMachine<N, NoInfer<S>, Col, KC, St, E, Cr, R>, "model"> & {
            readonly states: readonly S[];
            readonly statuses: readonly T[] & AllStates<N, T>;
        },
    ): StepMachine<N, S, Col, KC, St, E, Cr, R> {
        return { ...machine, model };
    };
}

/** A row's primary key under a step machine. */
export type KeyOf<KC extends string> = { readonly [P in KC]: number };

/** The transition table a step machine's creations, events and removals imply. A source equal to its event's destination is not an edge. */
export function stepTransitionsOf<
    N extends MachineModel,
    S extends string,
    Col extends keyof Scalars<N> & string,
    KC extends IntColumn<N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(machine: StepMachine<N, S, Col, KC, St, E, Cr, R>): Transition<S | Origin, Cr | E | R>[] {
    const edges: Transition<S | Origin, Cr | E | R>[] = [];
    for (const name of Object.keys(machine.creates) as Cr[]) {
        const { to, actor } = machine.creates[name];
        edges.push({ from: "∅", to, event: name, actor, guardSite: name });
    }
    for (const name of Object.keys(machine.events) as E[]) {
        const { from, to, actor } = machine.events[name];
        for (const source of from) {
            if (source !== to) edges.push({ from: source, to, event: name, actor, guardSite: name });
        }
    }
    for (const name of Object.keys(machine.removals) as R[]) {
        const { from, actor } = machine.removals[name];
        for (const source of from) edges.push({ from: source, to: "∅", event: name, actor, guardSite: name });
    }
    return edges;
}

export type StepApplyOptions<N extends MachineModel, Col extends keyof Scalars<N> & string> = {
    /** Further conditions on the admitting step, e.g. `{ status: "ACTIVE" }`. */
    where?: WhereOf<N>;
    /** Columns the machine does not own, written in the admitting step's statement. */
    with?: WithoutColumns<FullData<N, "updateMany">, Col>;
    /** The time the steps stamp; the engine's clock unless given. */
    at?: Date;
    /** Runs in the move's transaction once the admitting step takes the row, before the steps after it. */
    afterAdmitting?: (tx: TxClient) => Promise<void>;
} & AuditChoice<Scalars<N>>;

/** What `applySteps` did, and how many rows each step that ran matched. */
export type StepsApplied<S extends string, St extends string> = { readonly matched: Partial<Record<St, number>> } & (
    | { applied: true; from: S | null; to: S }
    | { applied: false; at: S | null }
);

/** The `where` that names one row by its primary key. */
function keyWhere<KC extends string>(key: readonly KC[], value: KeyOf<KC>): Record<string, unknown> {
    return Object.fromEntries(key.map((column) => [column, value[column]]));
}

/** The unique `where` Prisma's single-row methods take: the key column, or the compound key Prisma names by its columns. */
function uniqueWhere<KC extends string>(key: readonly KC[], value: KeyOf<KC>): Record<string, unknown> {
    return key.length === 1 ? keyWhere(key, value) : { [key.join("_")]: keyWhere(key, value) };
}

/** The audit row's entity and secondary entity for a row. */
function auditIds<KC extends string>(machine: { entity: KC; secondary?: KC }, value: KeyOf<KC>) {
    return { affectedEntityId: value[machine.entity], secondaryAffectedEntity: machine.secondary ? value[machine.secondary] : null };
}

/**
 * Locks the row at `key` until the transaction ends. The model and its key
 * columns go into the SQL by their Prisma names, so they carry no `@@map` or `@map`.
 */
async function lockRow(tx: TxClient, model: ModelName, key: readonly string[], value: Record<string, unknown>): Promise<void> {
    const match = key.map((column, i) => `"${column}" = $${i + 1}`).join(" AND ");
    await tx.$queryRawUnsafe(`SELECT 1 FROM "${model}" WHERE ${match} FOR UPDATE`, ...key.map((column) => value[column]));
}

/**
 * Runs `event` on the row at `key`, inside one transaction (a savepoint when `db`
 * is already one). The row is locked before the engine reads its state, so the
 * state it reports leaving is the one the steps move. Each step is a
 * compare-and-set on its own filter. Steps before the admitting one always run;
 * the admitting step carries `opts.where` and `opts.with`, and the event took the
 * row when it matched; `opts.afterAdmitting` and the steps after it run only then. A taken row gets its
 * audit row; a refusal reports the state the row is in afterwards.
 */
export async function applySteps<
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
    key: KeyOf<KC>,
    event: NoInfer<E>,
    opts: StepApplyOptions<N, Col>,
): Promise<StepsApplied<S, St>> {
    const spec: StepEvent<S, St> | undefined = machine.events[event];
    if (!spec) throw new Error(`${machine.model} has no event "${event}"`);
    const admittedBy = spec.admittedBy ?? spec.steps[spec.steps.length - 1];
    const one = keyWhere(machine.key, key);
    return withTable(db, machine.model, async (tx, table) => {
        await lockRow(tx, machine.model, machine.key, one);
        const before = await table.findFirst({ where: one });
        const from = before ? machine.classify(before) : null;
        const now = opts.at ?? new Date();
        const matched: Partial<Record<St, number>> = {};
        let admitted = false;
        for (const name of spec.steps) {
            const admitting = name === admittedBy;
            if (!admitting && matched[admittedBy] !== undefined && !admitted) break;
            const step = machine.steps[name];
            const { count } = await table.updateMany({
                where: { ...one, AND: admitting ? [step.where, opts.where ?? {}] : [step.where] },
                data: admitting ? Object.assign({}, opts.with, step.data(now)) : step.data(now),
            });
            matched[name] = count;
            if (admitting) {
                admitted = count === 1;
                if (admitted) await opts.afterAdmitting?.(tx);
            }
        }
        if (!admitted) {
            const after = await table.findFirst({ where: one });
            return { matched, applied: false, at: after ? machine.classify(after) : null };
        }
        const entry = await auditEntry(opts, from, spec.to, () => table.findFirst({ where: one }));
        if (entry) await recordAudit(tx, entry.actor, { ...entry.shape, action: entry.shape.action ?? "EDIT", tableName: machine.model, ...auditIds(machine, key) });
        return { matched, applied: true, from, to: spec.to };
    });
}

/**
 * Creates a row of a step machine by `creation`: the creation's state columns,
 * then `data` for the rest. Writes no audit row; the caller records the create in
 * the same transaction when it records one.
 */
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
    data: WithoutColumns<FullData<N, "create">, Col>,
): Promise<Scalars<N>> {
    const spec: Creation<N, S, Col> | undefined = machine.creates[creation];
    if (!spec) throw new Error(`${machine.model} has no creation "${creation}"`);
    return withTable(db, machine.model, (_tx, table) => table.create({ data: Object.assign({}, data, spec.data(new Date())) }));
}

export type RemoveOptions<N extends MachineModel> = {
    /** Further conditions on the row, in the same statement as the delete. */
    where?: WhereOf<N>;
} & AuditChoice<Scalars<N>>;

/**
 * Deletes the row at `key` by `removal`, inside one transaction (a savepoint when
 * `db` is already one), and returns it with the state it was in. The delete is
 * conditional on the removal's filter and `opts.where` in the same statement: a
 * row that is missing or does not match throws Prisma's P2025, as a second delete
 * of the same row does.
 */
export async function remove<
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
    key: KeyOf<KC>,
    removal: NoInfer<R>,
    opts: RemoveOptions<N>,
): Promise<{ row: Scalars<N>; from: S | null }> {
    const spec: Removal<N, S> | undefined = machine.removals[removal];
    if (!spec) throw new Error(`${machine.model} has no removal "${removal}"`);
    return withTable(db, machine.model, async (tx, table) => {
        const row = await table.delete({ where: { ...uniqueWhere(machine.key, key), AND: [spec.where, opts.where ?? {}] } });
        const from = machine.classify(row);
        const entry = await auditEntry(opts, from, null, async () => row);
        if (entry) await recordAudit(tx, entry.actor, { ...entry.shape, action: entry.shape.action ?? "DELETE", tableName: machine.model, ...auditIds(machine, key) });
        return { row, from };
    });
}
