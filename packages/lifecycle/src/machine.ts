/**
 * The state-machine engine. A machine declares its events (the states each
 * leaves from, the state it lands in, who performs it); its transition table is
 * derived from them. `apply` is the one runtime writer of a machine's state
 * column: a compare-and-set from the event's source states and the audit row, in
 * one transaction. A step machine, whose state spans several columns, moves by
 * `applySteps`, is created by `createAs` and deleted by `remove`. A track
 * machine, whose status the database derives from its columns, moves by
 * `applyTrack`: an event writes columns and reads the status back. The caller keeps
 * every reason a move is allowed now (roles, conflict-of-interest checks, locks
 * taken before the read).
 *
 * Generic over the client a machine runs on ({@link EngineTypes}), and Prisma is
 * imported as types only, so a machine definition stays importable from pages and
 * the artifact generator; the engine takes the client as a parameter.
 */
import type { ArgsOf, ModelName, Scalars, TypeMapShape } from "./sealed";
import type { Transition } from "./transitions";

/**
 * The types a machine's client fixes: its generated `Prisma.TypeMap`, its
 * transaction client, who acts, the extra fields a caller adds to the engine's
 * own audit row, and an audit row's change as a caller words it.
 */
export type EngineTypes = {
    typeMap: TypeMapShape;
    tx: object;
    actor: unknown;
    audit: unknown;
    record: unknown;
};

type TM<X extends EngineTypes> = X["typeMap"];

/** Models with a string-valued column `C`, the column a machine moves. */
export type MachineModel<T extends TypeMapShape, C extends string = "status"> = {
    [N in ModelName<T>]: Scalars<T, N> extends { [P in C]: string } ? N : never;
}[ModelName<T>];

export type StatusOf<T extends TypeMapShape, N extends ModelName<T>, C extends string = "status"> = Scalars<T, N>[C & keyof Scalars<T, N>] & string;

/** Integer columns of `N`, one of which a machine may name to go on its audit rows and hooks. */
export type IntColumn<T extends TypeMapShape, N extends ModelName<T>> = {
    [P in keyof Scalars<T, N>]: Scalars<T, N>[P] extends number ? P : never;
}[keyof Scalars<T, N>] &
    string;

/** The columns that name one row of `N`, with their values: its key, and its tenant scope when it has one. */
export type RowKey<T extends TypeMapShape, N extends ModelName<T>, P extends string> = { readonly [Q in P]: Scalars<T, N>[Q & keyof Scalars<T, N>] };

export type EventSpec<S extends string> = {
    readonly from: readonly S[];
    readonly to: S;
    /** Who performs it, e.g. "board" or "system". */
    readonly actor: string;
};

/** The row an on-enter hook is handed: its id and the machine's secondary column. */
export type MachineRow<T extends TypeMapShape, N extends ModelName<T>, K extends string> = { id: number } & {
    [P in K]: Scalars<T, N>[P & keyof Scalars<T, N>];
};

export type OnEnter<X extends EngineTypes, N extends ModelName<TM<X>>, K extends string> = (
    tx: X["tx"],
    row: MachineRow<TM<X>, N, K>,
    actor: X["actor"],
) => Promise<void>;

type MoveFacts = {
    readonly model: string;
    /** The row's first key column's value. */
    readonly entity: number | string;
    readonly secondary: number | null;
    readonly from: string | null;
    readonly to: string | null;
    readonly event: string;
};

/**
 * One move as its audit row records it: the row's entity and secondary entity,
 * the state left and entered (null for a row created or deleted), the event, the
 * actor, and either the reason and the caller's extra fields or the caller's own
 * wording of the change.
 */
export type Move<X extends EngineTypes> = MoveFacts & { readonly actor: X["actor"] } & (
    | { readonly reason: string; readonly audit?: X["audit"]; readonly record?: undefined }
    | { readonly record: X["record"]; readonly reason?: undefined; readonly audit?: undefined }
);

/** Writes a move's audit row inside the move's transaction. */
export type AuditWriter<X extends EngineTypes> = (tx: X["tx"], move: Move<X>) => Promise<unknown>;

/**
 * A machine as its client declares it, before its audit writer is bound. `C` is
 * the state column (`status` unless named), `KC` the key columns (`id` unless
 * named), `Sc` the tenant column every read and compare-and-set also filters on,
 * and `M` a second column the engine writes the same state to.
 */
export type MachineDeclaration<
    X extends EngineTypes,
    N extends MachineModel<TM<X>, C>,
    S extends StatusOf<TM<X>, N, C>,
    E extends string,
    K extends IntColumn<TM<X>, N> = never,
    C extends string = "status",
    KC extends string = "id",
    Sc extends string = never,
    M extends string = never,
> = {
    readonly model: N;
    readonly column?: C;
    readonly key?: readonly KC[];
    readonly scope?: Sc;
    readonly mirror?: M;
    readonly states: readonly S[];
    /** The state `create` makes a row in, or the states it may, the first by default. */
    readonly create: { readonly to: S | readonly S[]; readonly actor: string };
    readonly events: { readonly [Name in E]: EventSpec<S> };
    /** A column of the row recorded as the audit row's secondary entity and passed to hooks. */
    readonly secondary?: K;
    /** Runs in the move's transaction after the audit row, on a move into the state. */
    readonly onEnter?: { readonly [State in S]?: OnEnter<X, N, K> };
};

export type Machine<
    X extends EngineTypes,
    N extends MachineModel<TM<X>, C>,
    S extends StatusOf<TM<X>, N, C>,
    E extends string,
    K extends IntColumn<TM<X>, N> = never,
    C extends string = "status",
    KC extends string = "id",
    Sc extends string = never,
    M extends string = never,
> = MachineDeclaration<X, N, S, E, K, C, KC, Sc, M> & { readonly audit: AuditWriter<X> };

/** The pseudo-state a row is in before `create`. */
export type Origin = "∅";

/** The states list a machine must give: every value of its model's column `C`, when that column is an enum. */
export type AllStates<T extends TypeMapShape, N extends MachineModel<T, C>, S extends string, C extends string = "status"> = [Exclude<StatusOf<T, N, C>, S>] extends [never]
    ? readonly S[]
    : { readonly missingStates: Exclude<StatusOf<T, N, C>, S> };

/**
 * The transition table a machine's events imply: one edge per source state of
 * each event, plus the create edge. A source equal to its event's destination is
 * a no-op, not an edge.
 */
export function transitionsOf<S extends string, E extends string>(machine: {
    readonly create: { readonly to: S | readonly S[]; readonly actor: string };
    readonly events: { readonly [Name in E]: EventSpec<S> };
}): Transition<S | Origin, E | "create">[] {
    const edges: Transition<S | Origin, E | "create">[] = startsOf(machine).map((to) => ({ from: "∅", to, event: "create", actor: machine.create.actor, guardSite: "create" }));
    for (const event of Object.keys(machine.events) as E[]) {
        const { from, to, actor } = machine.events[event];
        for (const source of from) {
            if (source !== to) edges.push({ from: source, to, event, actor, guardSite: event });
        }
    }
    return edges;
}

/** The states `create` may make a row in, the default first. */
export function startsOf<S extends string>(machine: { readonly create: { readonly to: S | readonly S[] } }): readonly S[] {
    const { to } = machine.create;
    return typeof to === "string" ? [to] : to;
}

type Op = "create" | "updateMany";
type DataOf<T extends TypeMapShape, N extends ModelName<T>, O extends Op> = ArgsOf<T, N, O> extends { data: infer D } ? D : never;
type WithoutColumns<D, Col extends PropertyKey> = D extends unknown ? Omit<D, Col> & { [P in Col]?: undefined } : never;

/** Write data for a machine's row, without the state columns `Col` the engine sets. */
export type MachineData<T extends TypeMapShape, N extends ModelName<T>, O extends Op, Col extends PropertyKey = "status"> = WithoutColumns<
    Exclude<DataOf<T, N, O>, readonly unknown[]>,
    Col
>;

/** A filter on model `N`'s rows, as its bulk writes take it. */
export type WhereOf<T extends TypeMapShape, N extends ModelName<T>> = ArgsOf<T, N, "updateMany"> extends { where?: infer W } ? W : never;

/**
 * How a move is audited, and as whom. With `reason`, the engine's own row: the
 * state left and entered, the reason, and `audit`'s extra fields. With `record`,
 * the row a function returns for the row as the move left it (the deleted row,
 * for `remove`), or, for "none", no row; a "none" move names an actor only for an
 * on-enter hook.
 */
export type AuditChoice<X extends EngineTypes, Row> =
    | { actor: X["actor"]; reason: string; audit?: X["audit"]; record?: undefined }
    | { actor: X["actor"]; record: (row: Row) => X["record"]; reason?: undefined; audit?: undefined }
    | { actor?: X["actor"]; record: "none"; reason?: undefined; audit?: undefined };

export type ApplyOptions<X extends EngineTypes, N extends ModelName<TM<X>>, Col extends PropertyKey = "status"> = {
    /** Further compare-and-set conditions, e.g. `{ paidAt: null }`. */
    where?: WhereOf<TM<X>, N>;
    /** Columns the machine does not own, written in the same statement as the move. */
    with?: MachineData<TM<X>, N, "updateMany", Col>;
} & AuditChoice<X, Scalars<TM<X>, N>>;

/**
 * What `apply` did. `moved: false` is the no-op: the row was already at the
 * destination, so nothing was written and `opts.where` was not checked.
 */
export type Applied<S extends string> = { applied: true; moved: boolean; from: S; to: S } | { applied: false; at: S | null };

/** The operations the engine runs on a machine's table, whose full row is `Row`. */
type MachineTable<Row> = {
    findUnique(args: { where: Record<string, unknown>; select: Record<string, true> }): Promise<Record<string, unknown> | null>;
    findFirst(args: { where: Record<string, unknown> }): Promise<Row | null>;
    updateMany(args: { where: Record<string, unknown>; data: object }): Promise<{ count: number }>;
    create(args: { data: object; select: Record<string, true> }): Promise<Record<string, unknown>>;
    create(args: { data: object }): Promise<Row>;
    delete(args: { where: Record<string, unknown> }): Promise<Row>;
};

type Transacting<Tx> = { $transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };

/**
 * The delegate for `model` on `db`, typed `T`. The only place the engine leaves the
 * sealed types: a sealed client's writes cannot set a machine column, and Prisma's
 * delegates are typed per model, so reaching one by a model name held in a type
 * parameter takes a cast. Prisma names every delegate after its model with a
 * lower-case first letter.
 */
function delegateOf<T>(db: object, model: string): T {
    const key = model.charAt(0).toLowerCase() + model.slice(1);
    return (db as unknown as Record<string, T>)[key];
}

/** Runs `fn` in a transaction on `db` (a savepoint when `db` is already one) with the delegate for `model`. */
function withTable<X extends EngineTypes, N extends ModelName<TM<X>>, T>(
    db: object,
    model: N,
    fn: (tx: X["tx"], table: MachineTable<Scalars<TM<X>, N>>) => Promise<T>,
): Promise<T> {
    const run = (tx: X["tx"]) => fn(tx, delegateOf<MachineTable<Scalars<TM<X>, N>>>(tx, model));
    return "$transaction" in db ? (db as Transacting<X["tx"]>).$transaction(run) : run(db as X["tx"]);
}

/** The model names `Client` has a delegate for: each key but the `$` methods, capitalised. */
export type DelegateModel<Client> = { [K in keyof Client & string]: K extends `$${string}` ? never : Capitalize<K> }[keyof Client & string];

/**
 * Model `N`'s delegate on `db` with `Client`'s own types, so its sealed columns are
 * writable. Held only by the command module that owns columns no status machine
 * moves; it runs on `db` as given and opens no transaction.
 */
export function ownedDelegate<Client, N extends DelegateModel<Client>>(db: object, model: N): Client[Uncapitalize<N> & keyof Client] {
    return delegateOf<Client[Uncapitalize<N> & keyof Client]>(db, model);
}

/**
 * The move `opts` asks to audit, or null for none: the engine's own, or the
 * caller's, for the row `reread` returns as the move left it.
 */
async function auditedMove<X extends EngineTypes, Row>(opts: AuditChoice<X, Row>, facts: MoveFacts, reread: () => Promise<Row | null>): Promise<Move<X> | null> {
    if (opts.record === "none") return null;
    if (opts.record === undefined) return { ...facts, actor: opts.actor, reason: opts.reason, audit: opts.audit };
    const row = await reread();
    if (!row) throw new Error("The moved row is gone from its own transaction.");
    return { ...facts, actor: opts.actor, record: opts.record(row) };
}

/** What the engine reads of a machine to find and write its rows. */
type Layout<S extends string> = {
    readonly states: readonly S[];
    readonly column?: string;
    readonly key?: readonly string[];
    readonly scope?: string;
    readonly mirror?: string;
};

const columnOf = (machine: Layout<string>): string => machine.column ?? "status";

/** The `where` naming the row `row` gives: its key columns, and its scope column when the machine has one. */
function rowWhere(machine: Layout<string>, row: Record<string, unknown>): Record<string, unknown> {
    const columns = [...(machine.key ?? ["id"]), ...(machine.scope ? [machine.scope] : [])];
    return Object.fromEntries(columns.map((column) => [column, row[column]]));
}

/**
 * The same row as `findUnique` takes it: a compound key under the name Prisma
 * gives it, and the scope beside it, as `findUnique` accepts non-unique columns.
 */
function uniqueRowWhere(machine: Layout<string>, row: Record<string, unknown>): Record<string, unknown> {
    const key = machine.key ?? ["id"];
    const scope = machine.scope ? { [machine.scope]: row[machine.scope] } : {};
    return { ...scope, ...uniqueWhere(key, rowWhere({ states: [], key }, row)) };
}

/** The first key column's value, recorded as the audit row's entity. */
function entityOf(machine: Layout<string>, row: Record<string, unknown>): number | string {
    const value = row[(machine.key ?? ["id"])[0]];
    if (typeof value !== "number" && typeof value !== "string") throw new Error("A machine's first key column must hold a number or a string.");
    return value;
}

/** The state columns a move to `to` writes: the state column, and the mirror column when the machine has one. */
function stateData(machine: Layout<string>, to: string): Record<string, string> {
    return machine.mirror ? { [columnOf(machine)]: to, [machine.mirror]: to } : { [columnOf(machine)]: to };
}

/** The state of a row the engine read, or null when there is no row. */
function stateOf<S extends string>(machine: Layout<S>, row: Record<string, unknown> | null): S | null {
    const at = row?.[columnOf(machine)];
    return machine.states.find((state) => state === at) ?? null;
}

/**
 * Moves the row `row` names by `event`, inside one transaction (a savepoint when
 * `db` is already one). Refuses, with the state it found, only when the row is
 * not in one of the event's source states (or not in the scope `row` names) or a
 * concurrent write won the compare-and-set. A row already at the destination is
 * a successful no-op (`moved: false`): nothing is written, `opts.where` is not
 * checked and no hook runs.
 */
export async function apply<
    X extends EngineTypes,
    N extends MachineModel<TM<X>, C>,
    S extends StatusOf<TM<X>, N, C>,
    E extends string,
    K extends IntColumn<TM<X>, N>,
    C extends string,
    KC extends string,
    Sc extends string,
    M extends string,
>(
    db: object,
    machine: Machine<X, N, S, E, K, C, KC, Sc, M>,
    row: RowKey<TM<X>, N, KC | Sc>,
    event: NoInfer<E>,
    opts: ApplyOptions<X, N, C | M>,
): Promise<Applied<S>> {
    const spec: EventSpec<S> | undefined = machine.events[event];
    if (!spec) throw new Error(`${machine.model} has no event "${event}"`);
    const { from, to } = spec;
    const secondary = machine.secondary;
    const column = columnOf(machine);
    const one = rowWhere(machine, row);
    const unique = uniqueRowWhere(machine, row);
    return withTable<X, N, Applied<S>>(db, machine.model, async (tx, table) => {
        const select: Record<string, true> = secondary ? { [column]: true, [secondary]: true } : { [column]: true };
        const found = await table.findUnique({ where: unique, select });
        const at = stateOf(machine, found);
        if (at === null || !from.includes(at)) return { applied: false, at };
        if (at === to) return { applied: true, moved: false, from: at, to };

        const { count } = await table.updateMany({
            where: { ...one, [column]: at, AND: [opts.where ?? {}] },
            data: { ...opts.with, ...stateData(machine, to) },
        });
        if (count !== 1) {
            const now = await table.findUnique({ where: unique, select: { [column]: true } });
            return { applied: false, at: stateOf(machine, now) };
        }

        const secondaryId = secondary && found ? Number(found[secondary]) : null;
        const facts = { model: machine.model, entity: entityOf(machine, one), secondary: secondaryId, from: at, to, event };
        const move = await auditedMove(opts, facts, () => table.findFirst({ where: one }));
        if (move) await machine.audit(tx, move);
        const hook = machine.onEnter?.[to];
        if (hook) {
            if (!opts.actor) throw new Error(`${machine.model} runs a hook on entering ${to}, so the move needs an actor.`);
            const hookRow = (secondary ? { ...one, [secondary]: secondaryId } : one) as MachineRow<TM<X>, N, K>;
            await hook(tx, hookRow, opts.actor);
        }
        return { applied: true, moved: true, from: at, to };
    });
}

/**
 * Creates a row of the machine's model in `start`, one of its create states (the
 * first unless named), and returns its key. Writes no audit row.
 */
export async function create<
    X extends EngineTypes,
    N extends MachineModel<TM<X>, C>,
    S extends StatusOf<TM<X>, N, C>,
    E extends string,
    K extends IntColumn<TM<X>, N>,
    C extends string,
    KC extends string,
    Sc extends string,
    M extends string,
>(
    db: object,
    machine: Machine<X, N, S, E, K, C, KC, Sc, M>,
    data: MachineData<TM<X>, N, "create", C | M>,
    start: NoInfer<S> = startsOf(machine)[0],
): Promise<RowKey<TM<X>, N, KC>> {
    if (!startsOf(machine).includes(start)) throw new Error(`${machine.model} is not created in ${start}`);
    const select = Object.fromEntries((machine.key ?? ["id"]).map((column): [string, true] => [column, true]));
    const created = await withTable<X, N, Record<string, unknown>>(db, machine.model, (_tx, table) =>
        table.create({ data: { ...data, ...stateData(machine, start) }, select }),
    );
    return created as RowKey<TM<X>, N, KC>;
}

/** A machine's state columns, as the engine reads them to name the state. */
type Columns<T extends TypeMapShape, N extends ModelName<T>, Col extends keyof Scalars<T, N>> = Pick<Scalars<T, N>, Col>;

/** Write data for model `N` as Prisma takes it, one row at a time. */
type FullData<T extends TypeMapShape, N extends ModelName<T>, O extends Op> = Exclude<DataOf<T, N, O>, readonly unknown[]> & object;

/** Write data for creating a step machine's row, without the state columns its creation sets. */
export type StepCreateData<T extends TypeMapShape, N extends ModelName<T>, Col extends PropertyKey> = WithoutColumns<FullData<T, N, "create">, Col>;

/** One compare-and-set of a step machine: the rows it may take, and the state columns it writes. */
export type Step<T extends TypeMapShape, N extends ModelName<T>> = {
    readonly where: WhereOf<T, N>;
    readonly data: (now: Date) => FullData<T, N, "updateMany">;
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
export type Creation<T extends TypeMapShape, N extends ModelName<T>, S extends string, Col extends keyof Scalars<T, N>> = {
    readonly to: S;
    readonly actor: string;
    readonly data: (now: Date) => Partial<Columns<T, N, Col>>;
};

/** A way a row of a step machine is deleted: the rows it may take, and the named states they are in. */
export type Removal<T extends TypeMapShape, N extends ModelName<T>, S extends string> = {
    readonly from: readonly S[];
    readonly actor: string;
    readonly where: WhereOf<T, N>;
};

/**
 * A machine whose state spans several columns. `classify` names the state of a
 * row from its `columns`; each event is a sequence of compare-and-set steps, and
 * the admitting step's filter, not `from`, decides whether the event takes a
 * row. `checkAdmission` holds the two to the same states.
 */
export type StepMachine<
    X extends EngineTypes,
    N extends ModelName<TM<X>>,
    S extends string,
    Col extends keyof Scalars<TM<X>, N> & string,
    KC extends IntColumn<TM<X>, N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
> = {
    readonly model: N;
    /** The model's table, when it has an `@@map`. */
    readonly table?: string;
    /** The columns of the model's primary key. */
    readonly key: readonly KC[];
    /** The key column recorded as the audit row's entity, and the one recorded as its secondary entity. */
    readonly entity: KC;
    readonly secondary?: KC;
    readonly columns: readonly Col[];
    /** Every value of the model's status enum; empty when the model has no status column. */
    readonly statuses: readonly StatusOf<TM<X>, N>[];
    readonly states: readonly S[];
    /** The named state of a row, or null for a row no state describes. */
    readonly classify: (row: Columns<TM<X>, N, Col>) => S | null;
    readonly creates: { readonly [Name in Cr]: Creation<TM<X>, N, S, Col> };
    readonly steps: { readonly [Name in St]: Step<TM<X>, N> };
    readonly events: { readonly [Name in E]: StepEvent<S, St> };
    readonly removals: { readonly [Name in R]: Removal<TM<X>, N, S> };
    readonly audit: AuditWriter<X>;
};

/** A row's primary key under a step machine. */
export type KeyOf<KC extends string> = { readonly [P in KC]: number };

/** The transition table a step machine's creations, events and removals imply. A source equal to its event's destination is not an edge. */
export function stepTransitionsOf<S extends string, Cr extends string, E extends string, R extends string>(machine: {
    readonly creates: { readonly [Name in Cr]: { readonly to: S; readonly actor: string } };
    readonly events: { readonly [Name in E]: { readonly from: readonly S[]; readonly to: S; readonly actor: string } };
    readonly removals: { readonly [Name in R]: { readonly from: readonly S[]; readonly actor: string } };
}): Transition<S | Origin, Cr | E | R>[] {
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

export type StepApplyOptions<X extends EngineTypes, N extends ModelName<TM<X>>, Col extends keyof Scalars<TM<X>, N> & string> = {
    /** Further conditions on the admitting step, e.g. `{ status: "ACTIVE" }`. */
    where?: WhereOf<TM<X>, N>;
    /** Columns the machine does not own, written in the admitting step's statement. */
    with?: WithoutColumns<FullData<TM<X>, N, "updateMany">, Col>;
    /** The time the steps stamp; the engine's clock unless given. */
    at?: Date;
} & AuditChoice<X, Scalars<TM<X>, N>>;

/** What `applySteps` did, and how many rows each step that ran matched. */
export type StepsApplied<S extends string, St extends string> = { readonly matched: Partial<Record<St, number>> } & (
    | { applied: true; from: S | null; to: S }
    | { applied: false; at: S | null }
);

/** The `where` that names one row by its primary key. */
function keyWhere<KC extends string>(key: readonly KC[], value: { readonly [P in KC]: unknown }): Record<string, unknown> {
    return Object.fromEntries(key.map((column) => [column, value[column]]));
}

/** The unique `where` Prisma's single-row methods take: the key column, or the compound key Prisma names by its columns. */
function uniqueWhere<KC extends string>(key: readonly KC[], value: { readonly [P in KC]: unknown }): Record<string, unknown> {
    return key.length === 1 ? keyWhere(key, value) : { [key.join("_")]: keyWhere(key, value) };
}

/** The audit row's entity and secondary entity for a row. */
function auditIds<KC extends string>(machine: { entity: KC; secondary?: KC }, value: KeyOf<KC>) {
    return { entity: value[machine.entity], secondary: machine.secondary ? value[machine.secondary] : null };
}

type RawQuery = { $queryRawUnsafe(query: string, ...values: unknown[]): Promise<unknown> };

/**
 * Locks the row of `table` at `key` until the transaction ends. The key columns
 * go into the SQL by their Prisma names, so they carry no `@map`.
 */
async function lockRow(tx: object, table: string, key: readonly string[], value: Record<string, unknown>): Promise<void> {
    const match = key.map((column, i) => `"${column}" = $${i + 1}`).join(" AND ");
    await (tx as RawQuery).$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE ${match} FOR UPDATE`, ...key.map((column) => value[column]));
}

/**
 * Runs `event` on the row at `key`, inside one transaction (a savepoint when `db`
 * is already one). The row is locked before the engine reads its state, so the
 * state it reports leaving is the one the steps move. Each step is a
 * compare-and-set on its own filter. Steps before the admitting one always run;
 * the admitting step carries `opts.where` and `opts.with`, and the event took the
 * row when it matched; the steps after it run only then. A taken row gets its
 * audit row; a refusal reports the state the row is in afterwards.
 */
export async function applySteps<
    X extends EngineTypes,
    N extends ModelName<TM<X>>,
    S extends string,
    Col extends keyof Scalars<TM<X>, N> & string,
    KC extends IntColumn<TM<X>, N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(
    db: object,
    machine: StepMachine<X, N, S, Col, KC, St, E, Cr, R>,
    key: KeyOf<KC>,
    event: NoInfer<E>,
    opts: StepApplyOptions<X, N, Col>,
): Promise<StepsApplied<S, St>> {
    const spec: StepEvent<S, St> | undefined = machine.events[event];
    if (!spec) throw new Error(`${machine.model} has no event "${event}"`);
    const admittedBy = spec.admittedBy ?? spec.steps[spec.steps.length - 1];
    const one = keyWhere(machine.key, key);
    return withTable<X, N, StepsApplied<S, St>>(db, machine.model, async (tx, table) => {
        await lockRow(tx, machine.table ?? machine.model, machine.key, one);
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
            if (admitting) admitted = count === 1;
        }
        if (!admitted) {
            const after = await table.findFirst({ where: one });
            return { matched, applied: false, at: after ? machine.classify(after) : null };
        }
        const move = await auditedMove(opts, { model: machine.model, ...auditIds(machine, key), from, to: spec.to, event }, () => table.findFirst({ where: one }));
        if (move) await machine.audit(tx, move);
        return { matched, applied: true, from, to: spec.to };
    });
}

/**
 * Creates a row of a step machine by `creation`: the creation's state columns,
 * then `data` for the rest. Writes no audit row; the caller records the create in
 * the same transaction when it records one.
 */
export function createAs<
    X extends EngineTypes,
    N extends ModelName<TM<X>>,
    S extends string,
    Col extends keyof Scalars<TM<X>, N> & string,
    KC extends IntColumn<TM<X>, N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(
    db: object,
    machine: StepMachine<X, N, S, Col, KC, St, E, Cr, R>,
    creation: NoInfer<Cr>,
    data: StepCreateData<TM<X>, N, Col>,
): Promise<Scalars<TM<X>, N>> {
    const spec: Creation<TM<X>, N, S, Col> | undefined = machine.creates[creation];
    if (!spec) throw new Error(`${machine.model} has no creation "${creation}"`);
    return withTable<X, N, Scalars<TM<X>, N>>(db, machine.model, (_tx, table) => table.create({ data: Object.assign({}, data, spec.data(new Date())) }));
}

/** Date columns of `N`, one of which a track machine stamps when the status changes. */
export type DateColumn<T extends TypeMapShape, N extends ModelName<T>> = {
    [P in keyof Scalars<T, N>]: Scalars<T, N>[P] extends Date | null ? P : never;
}[keyof Scalars<T, N>] &
    string;

/** An event of a track machine: the derived statuses it may happen in, and the track columns it writes. */
export type TrackEvent<S extends string, Col extends string> = {
    readonly from: readonly S[];
    readonly actor: string;
    readonly writes: readonly Col[];
};

/**
 * A machine whose status the database derives from its track columns. An event
 * writes track columns; the status is read back from the generated column
 * `derived`. When it changes, the engine stamps `stamp`, writes `legacy` (the
 * stored status older code still reads), and runs the on-enter hook. A derived
 * status in `legacy.keeps` leaves `legacy` at the step it already holds.
 */
export type TrackMachine<
    X extends EngineTypes,
    N extends MachineModel<TM<X>, D> & MachineModel<TM<X>, L>,
    S extends StatusOf<TM<X>, N, D>,
    Col extends keyof Scalars<TM<X>, N> & string,
    E extends string,
    D extends string,
    L extends string,
    St extends DateColumn<TM<X>, N>,
    K extends IntColumn<TM<X>, N> = never,
> = {
    readonly model: N;
    /** The model's table, when it has an `@@map`. */
    readonly table?: string;
    readonly states: readonly S[];
    /** The generated status column. */
    readonly derived: D;
    readonly legacy: { readonly column: L; readonly keeps: readonly S[] };
    readonly stamp: St;
    /** The track columns the events write. */
    readonly columns: readonly Col[];
    readonly events: { readonly [Name in E]: TrackEvent<S, Col> };
    /** A column of the row recorded as the audit row's secondary entity. */
    readonly secondary?: K;
    /** Runs in the event's transaction after the audit row, when the status changes into the state. */
    readonly onEnter?: { readonly [State in S]?: TrackOnEnter<X> };
    readonly audit: AuditWriter<X>;
};

/** An on-enter hook of a track machine, handed the row's key. */
export type TrackOnEnter<X extends EngineTypes> = (tx: X["tx"], row: KeyOf<"id">, actor: X["actor"]) => Promise<void>;

/** The track columns an event writes, as Prisma's bulk update takes them. */
export type TrackData<T extends TypeMapShape, N extends ModelName<T>, Col extends string> = Partial<Pick<FullData<T, N, "updateMany">, Col & keyof FullData<T, N, "updateMany">>>;

export type TrackApplyOptions<X extends EngineTypes, N extends ModelName<TM<X>>, Col extends string, Engine extends string> = {
    /** The event's track columns; each must be one the event writes. */
    data: TrackData<TM<X>, N, Col>;
    /** Further conditions on the update, e.g. `{ paidAt: null }`. */
    where?: WhereOf<TM<X>, N>;
    /** Columns the machine does not own, written in the same statement as the track columns. */
    with?: WithoutColumns<FullData<TM<X>, N, "updateMany">, Col | Engine>;
    /** The time stamped when the status changes; the engine's clock unless given. */
    at?: Date;
} & AuditChoice<X, Scalars<TM<X>, N>>;

/** The operations the engine runs on a track machine's table. */
type TrackTable<Row> = MachineTable<Row> & {
    updateManyAndReturn(args: { where: Record<string, unknown>; data: object; select: Record<string, true> }): Promise<Record<string, unknown>[]>;
};

/** The status in `value`, when it is one of `states`. */
function namedState<S extends string>(states: readonly S[], value: unknown): S | null {
    return states.find((state) => state === value) ?? null;
}

/**
 * Runs track event `event` on the row at `key`, inside one transaction (a
 * savepoint when `db` is already one). The row is locked before the engine reads
 * its derived status. The event is refused, with the status found, when the row is
 * not in one of the event's source statuses or `opts.where` does not match.
 * Otherwise the track columns are written and the derived status read back in the
 * same statement, and the audit row is written. A changed status also stamps the
 * machine's stamp column, writes its legacy column, and runs the on-enter hook,
 * all after the read-back; an unchanged one (`moved: false`) does none of these.
 */
export async function applyTrack<
    X extends EngineTypes,
    N extends MachineModel<TM<X>, D> & MachineModel<TM<X>, L>,
    S extends StatusOf<TM<X>, N, D>,
    Col extends keyof Scalars<TM<X>, N> & string,
    E extends string,
    D extends string,
    L extends string,
    St extends DateColumn<TM<X>, N>,
    K extends IntColumn<TM<X>, N>,
>(
    db: object,
    machine: TrackMachine<X, N, S, Col, E, D, L, St, K>,
    key: KeyOf<"id">,
    event: NoInfer<E>,
    opts: TrackApplyOptions<X, N, Col, D | L | St>,
): Promise<Applied<S>> {
    const spec: TrackEvent<S, Col> | undefined = machine.events[event];
    if (!spec) throw new Error(`${machine.model} has no event "${event}"`);
    const stray = Object.keys(opts.data).filter((column) => !spec.writes.some((written) => written === column));
    if (stray.length > 0) throw new Error(`${machine.model} event "${event}" does not write ${stray.join(", ")}.`);
    const { derived, secondary } = machine;
    const one = keyWhere(["id"], key);
    return withTable<X, N, Applied<S>>(db, machine.model, async (tx) => {
        const table = delegateOf<TrackTable<Scalars<TM<X>, N>>>(tx, machine.model);
        await lockRow(tx, machine.table ?? machine.model, ["id"], one);
        const select: Record<string, true> = secondary ? { [derived]: true, [secondary]: true } : { [derived]: true };
        const found = await table.findUnique({ where: one, select });
        const at = namedState(machine.states, found?.[derived]);
        if (at === null || !spec.from.includes(at)) return { applied: false, at };

        const written = await table.updateManyAndReturn({
            where: { ...one, [derived]: at, AND: [opts.where ?? {}] },
            data: { ...opts.with, ...opts.data },
            select: { [derived]: true },
        });
        if (written.length !== 1) return { applied: false, at };
        const to = namedState(machine.states, written[0][derived]);
        if (to === null) throw new Error(`${machine.model} derived a status its machine does not name: ${String(written[0][derived])}.`);

        const moved = to !== at;
        if (moved) {
            const legacy = machine.legacy.keeps.includes(to) ? {} : { [machine.legacy.column]: to };
            await table.updateMany({ where: one, data: { [machine.stamp]: opts.at ?? new Date(), ...legacy } });
        }

        const secondaryId = secondary && found ? Number(found[secondary]) : null;
        const facts = { model: machine.model, entity: key.id, secondary: secondaryId, from: at, to, event };
        const move = await auditedMove(opts, facts, () => table.findFirst({ where: one }));
        if (move) await machine.audit(tx, move);
        const hook = moved ? machine.onEnter?.[to] : undefined;
        if (hook) {
            if (!opts.actor) throw new Error(`${machine.model} runs a hook on entering ${to}, so the event needs an actor.`);
            await hook(tx, { id: key.id }, opts.actor);
        }
        return { applied: true, moved, from: at, to };
    });
}

export type RemoveOptions<X extends EngineTypes, N extends ModelName<TM<X>>> = {
    /** Further conditions on the row, in the same statement as the delete. */
    where?: WhereOf<TM<X>, N>;
} & AuditChoice<X, Scalars<TM<X>, N>>;

/**
 * Deletes the row at `key` by `removal`, inside one transaction (a savepoint when
 * `db` is already one), and returns it with the state it was in. The delete is
 * conditional on the removal's filter and `opts.where` in the same statement: a
 * row that is missing or does not match throws Prisma's P2025, as a second delete
 * of the same row does.
 */
export async function remove<
    X extends EngineTypes,
    N extends ModelName<TM<X>>,
    S extends string,
    Col extends keyof Scalars<TM<X>, N> & string,
    KC extends IntColumn<TM<X>, N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(
    db: object,
    machine: StepMachine<X, N, S, Col, KC, St, E, Cr, R>,
    key: KeyOf<KC>,
    removal: NoInfer<R>,
    opts: RemoveOptions<X, N>,
): Promise<{ row: Scalars<TM<X>, N>; from: S | null }> {
    const spec: Removal<TM<X>, N, S> | undefined = machine.removals[removal];
    if (!spec) throw new Error(`${machine.model} has no removal "${removal}"`);
    return withTable<X, N, { row: Scalars<TM<X>, N>; from: S | null }>(db, machine.model, async (tx, table) => {
        const row = await table.delete({ where: { ...uniqueWhere(machine.key, key), AND: [spec.where, opts.where ?? {}] } });
        const from = machine.classify(row);
        const move = await auditedMove(opts, { model: machine.model, ...auditIds(machine, key), from, to: null, event: removal }, async () => row);
        if (move) await machine.audit(tx, move);
        return { row, from };
    });
}
