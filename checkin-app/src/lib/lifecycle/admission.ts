/**
 * Holds a step machine's filters to its named states: each event's admitting step
 * must take a row exactly when the row is in one of the event's `from` states, and
 * each removal likewise. The filters run in memory over sample rows, so the check
 * runs in a unit test; the database run of the same filters is the machine's own
 * integration test.
 *
 * Pure: the machine's types are imported as types only.
 */
import type { IntColumn, MachineModel, StepMachine } from "./machine";
import type { Scalars } from "./sealed";

/** A filter that takes a row in a state its event does not leave from (`admits: true`), or refuses one it does. */
export type AdmissionMismatch = { readonly event: string; readonly state: string; readonly admits: boolean };

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
    return typeof value === "object" && value !== null && !(value instanceof Date) && !Array.isArray(value);
}

function sameValue(a: unknown, b: unknown): boolean {
    return a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
}

/** Whether `value` meets one field's condition: a value, or `{ not }`, `{ in }`, `{ notIn }`, `{ equals }`. */
function meets(value: unknown, condition: unknown): boolean {
    if (!isRecord(condition)) return sameValue(value, condition);
    return Object.entries(condition).every(([op, operand]) => {
        switch (op) {
            case "equals":
                return sameValue(value, operand);
            case "not":
                return !meets(value, operand);
            case "in":
                return Array.isArray(operand) && operand.some((v) => sameValue(value, v));
            case "notIn":
                return Array.isArray(operand) && !operand.some((v) => sameValue(value, v));
            default:
                throw new Error(`The admission check cannot read the filter operator "${op}".`);
        }
    });
}

/** Whether `row` matches a Prisma `where` built from field conditions, `AND`, `OR` and `NOT`. */
export function matchesWhere(row: Row, where: unknown): boolean {
    if (!isRecord(where)) throw new Error("A filter must be an object.");
    const all = (clauses: unknown) => (Array.isArray(clauses) ? clauses : [clauses]).every((clause) => matchesWhere(row, clause));
    return Object.entries(where).every(([field, condition]) => {
        if (field === "AND") return all(condition);
        if (field === "OR") return Array.isArray(condition) && condition.some((clause) => matchesWhere(row, clause));
        if (field === "NOT") return !all(condition);
        if (!(field in row)) throw new Error(`The admission check has no column "${field}" in its sample rows.`);
        return meets(row[field], condition);
    });
}

/**
 * Every place a filter of `machine` disagrees with its named states, over `rows`.
 * An event's steps before its admitting step run on the row first, as the engine
 * runs them. Throws when a named state has no row in `rows`, so the check covers
 * every state. Rows no state describes are skipped.
 */
export function checkAdmission<
    N extends MachineModel,
    S extends string,
    Col extends keyof Scalars<N> & string,
    KC extends IntColumn<N>,
    St extends string,
    E extends string,
    Cr extends string,
    R extends string,
>(machine: StepMachine<N, S, Col, KC, St, E, Cr, R>, rows: readonly Pick<Scalars<N>, Col>[]): AdmissionMismatch[] {
    const named = rows.flatMap((row) => {
        const state = machine.classify(row);
        return state === null ? [] : [{ row: { ...row }, state }];
    });
    const unsampled = machine.states.filter((state) => !named.some((n) => n.state === state));
    if (unsampled.length > 0) throw new Error(`No sample row is in ${unsampled.join(", ")}.`);

    const now = new Date();
    const mismatches = new Map<string, AdmissionMismatch>();
    const compare = (event: string, from: readonly S[], admits: (row: Row) => boolean) => {
        for (const { row, state } of named) {
            const taken = admits(row);
            if (taken !== from.includes(state)) mismatches.set(`${event} ${state}`, { event, state, admits: taken });
        }
    };

    for (const name of Object.keys(machine.events) as E[]) {
        const { steps, admittedBy, from } = machine.events[name];
        const admitting = admittedBy ?? steps[steps.length - 1];
        const before = steps.slice(0, steps.indexOf(admitting));
        compare(name, from, (start) => {
            let row = start;
            for (const step of before) {
                if (matchesWhere(row, machine.steps[step].where)) row = { ...row, ...machine.steps[step].data(now) };
            }
            return matchesWhere(row, machine.steps[admitting].where);
        });
    }
    for (const name of Object.keys(machine.removals) as R[]) {
        const { from, where } = machine.removals[name];
        compare(name, from, (row) => matchesWhere(row, where));
    }
    return [...mismatches.values()];
}
