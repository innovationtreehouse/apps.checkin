import type { CheckGate } from "@/generated/prisma/client";
import type { ProcessKind, ProcessStatus } from "@/lib/membership/lifecycle";

/**
 * The rules that derive an application's status from its track columns: one ordered
 * table, read top to bottom, the first matching arm wins. The database's generated
 * `derivedStatus` column is emitted from it (`derivedStatusSql`), and `deriveStatus`
 * evaluates it in TypeScript.
 */

/** The track columns the rules read as set or unset. */
export type TrackColumn = "archivedAt" | "blockedAt" | "bgClearedAt" | "contractSignedAt" | "refundOwedAt" | "submittedAt" | "paidAt";

export type Condition =
    | { set: TrackColumn }
    | { unset: TrackColumn }
    | { gate: CheckGate }
    | { kind: readonly ProcessKind[] }
    | { all: readonly Condition[] }
    | { any: readonly Condition[] };

export type Arm = { when: Condition | null; status: ProcessStatus };

export type TrackRow = { kind: ProcessKind; checkGate: CheckGate } & Record<TrackColumn, boolean>;

const AGREEMENT_KINDS: readonly ProcessKind[] = ["PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT", "MEMBERSHIP_RESIGN"];

export const DERIVATION: readonly Arm[] = [
    { when: { set: "archivedAt" }, status: "ARCHIVED" },
    // A check review: a block beats a clearance stamp.
    { when: { all: [{ kind: ["PERSON_BG"] }, { set: "blockedAt" }] }, status: "BLOCKED" },
    { when: { all: [{ kind: ["PERSON_BG"] }, { set: "bgClearedAt" }] }, status: "ACTIVE" },
    { when: { kind: ["PERSON_BG"] }, status: "PENDING_BG_REVIEW" },
    // An agreement row still in this table.
    { when: { all: [{ kind: AGREEMENT_KINDS }, { set: "contractSignedAt" }] }, status: "ACTIVE" },
    { when: { kind: AGREEMENT_KINDS }, status: "PENDING_EXTERNAL_ACTION" },
    // A household application.
    { when: { set: "refundOwedAt" }, status: "PENDING_REFUND" },
    { when: { any: [{ set: "blockedAt" }, { gate: "BLOCKED" }] }, status: "BLOCKED" },
    { when: { all: [{ unset: "submittedAt" }, { kind: ["RENEWAL"] }] }, status: "PENDING_RENEWAL" },
    { when: { unset: "submittedAt" }, status: "INTAKE" },
    { when: { all: [{ set: "paidAt" }, { set: "contractSignedAt" }, { gate: "CLEARED" }] }, status: "ACTIVE" },
    { when: { any: [{ unset: "contractSignedAt" }, { gate: "NOT_STARTED" }] }, status: "PENDING_EXTERNAL_ACTION" },
    { when: { unset: "paidAt" }, status: "PENDING_PAYMENT" },
    { when: null, status: "PENDING_BG_CLEARANCE" },
];

function holds(c: Condition, row: TrackRow): boolean {
    if ("set" in c) return row[c.set];
    if ("unset" in c) return !row[c.unset];
    if ("gate" in c) return row.checkGate === c.gate;
    if ("kind" in c) return c.kind.includes(row.kind);
    if ("all" in c) return c.all.every((d) => holds(d, row));
    return c.any.some((d) => holds(d, row));
}

/** The status the rules give `row`. */
export function deriveStatus(row: TrackRow): ProcessStatus {
    for (const arm of DERIVATION) {
        if (arm.when === null || holds(arm.when, row)) return arm.status;
    }
    throw new Error("The derivation has no final arm.");
}

const literal = (value: string, type: string) => `'${value}'::"${type}"`;

function conditionSql(c: Condition, nested: boolean): string {
    if ("set" in c) return `"${c.set}" IS NOT NULL`;
    if ("unset" in c) return `"${c.unset}" IS NULL`;
    if ("gate" in c) return `"checkGate" = ${literal(c.gate, "CheckGate")}`;
    if ("kind" in c) {
        const kinds = c.kind.map((k) => literal(k, "OrgMembershipProcessKind"));
        return kinds.length === 1 ? `"kind" = ${kinds[0]}` : `"kind" IN (${kinds.join(", ")})`;
    }
    if ("all" in c) return c.all.map((d) => conditionSql(d, true)).join(" AND ");
    const any = c.any.map((d) => conditionSql(d, true)).join(" OR ");
    return nested ? `(${any})` : any;
}

/** The generated column's expression, as the migration that adds the column writes it. */
export function derivedStatusSql(): string {
    const lines = DERIVATION.map((arm) => {
        const status = literal(arm.status, "OrgMembershipProcessStatus");
        return arm.when === null ? `    ELSE ${status}` : `    WHEN ${conditionSql(arm.when, false)} THEN ${status}`;
    });
    return ["CASE", ...lines, "END"].join("\n");
}
