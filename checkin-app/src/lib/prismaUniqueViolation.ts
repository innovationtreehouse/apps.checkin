interface P2002Meta {
    target?: string[] | string;
    table?: string;
    driverAdapterError?: { cause?: { constraint?: { fields?: string[]; index?: string }; table?: string } };
}

/** Unique indexes in prisma/migrations whose names are not `<Table>_<col>_<col>_key` for their own table and columns. */
const CUSTOM_INDEX_FIELDS: Record<string, string[]> = {
    Visit_one_open_per_participant: ["personId"],
    membership_one_inflight_initial: ["orgMembershipId"],
    membership_one_inflight_renewal: ["orgMembershipId"],
    BgAttestation_processId_reviewerId_subjectPersonId_key: ["processId", "reviewerId", "subjectPersonId"],
    PaymentException_kind_order_no_person_key: ["kind", "shopifyOrderId"],
    PaymentException_kind_order_person_key: ["kind", "shopifyOrderId", "personId"],
    MembershipPayment_one_unrefunded_paying: ["processId"],
    PaymentPlanRequest_one_open: ["processId"],
};

// ponytail: splits on "_", so a snake_case column comes back as its words; read it from CUSTOM_INDEX_FIELDS if a caller needs one.
function indexFields(index: string, table: string | undefined): string[] {
    const custom = CUSTOM_INDEX_FIELDS[index];
    if (custom) return custom;
    const prefix = table ? `${table}_` : "";
    if (!index.startsWith(prefix) || !index.endsWith("_key")) return [index];
    return index.slice(prefix.length, -"_key".length).split("_");
}

/**
 * Column names a P2002 collided on, or undefined if `error` is not a P2002.
 * @prisma/adapter-pg reports no `meta.target`: it names the violated index
 * (`constraint.index`) when Postgres does, and parses the fields from the
 * `Key ("col")=(...)` detail only when it does not.
 * Pinned by src/app/__tests__/scanFlushRace.integration.test.ts.
 */
export function uniqueViolationFields(error: unknown): string[] | undefined {
    if (typeof error !== "object" || error === null || (error as { code?: unknown }).code !== "P2002") {
        return undefined;
    }
    const meta = (error as { meta?: P2002Meta }).meta;
    const cause = meta?.driverAdapterError?.cause;
    const index = cause?.constraint?.index;
    if (!meta?.target && index) return indexFields(index, meta?.table ?? cause?.table);
    const raw = meta?.target ?? cause?.constraint?.fields ?? [];
    return (Array.isArray(raw) ? raw : [raw]).map((f) => f.replace(/^"|"$/g, ""));
}

/** True when `error` is a Prisma known-request error with this code. Read by code, so it holds for any client instance. */
export function isPrismaError(error: unknown, code: string): boolean {
    return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}
