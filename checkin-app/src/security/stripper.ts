/**
 * The bag stripper — the enforcement function that decides whether each field
 * reaches the response wire. Separated from handler.ts so it can be unit-
 * tested in isolation, without dragging in NextAuth / NextResponse / etc.
 *
 * Inputs:
 *   - modelName / value : the bag entry being walked (recursive)
 *   - tokens            : the view's permission tokens for the resolved role
 *   - callerCtx         : prefetched per-request caller context
 *
 * For each scalar field, visibility is decided by `fieldVisible(tier, tokens,
 * scopes)` where `scopes = scopesHeld(modelName, row, callerCtx)` — the
 * per-row predicate; a field a file route serves is never emitted. Relations
 * are recursed into, and dropped when no row of the target could show the view
 * a field. A row that shows no field reads as absent, in a top-level list and
 * in a relation (see hideEmptyRows). Each `_count` key is gated to relations
 * the view can see (see relationVisible), and dropped when the response also
 * carries that relation's rows and one could be hidden (see rowsAlwaysShow), so
 * the count never reveals how many were. Rows of a model in `hidden` (the
 * route's roster, for a view without the `roster` token) are withheld whole.
 *
 * IMPORTANT: This file is CODEOWNERS-gated.
 */
import { classifications, relations, fieldVisible, isFileOnlyField, modelVisible, type Scope, type Tier, type Token } from './core';
import { scopesHeld, type CallerContext } from './access-resolvers';

const NO_SCOPES: ReadonlySet<Scope> = new Set();
const NO_MODELS: ReadonlySet<string> = new Set();

export function stripBag(
    bag: Record<string, unknown>,
    tokens: readonly Token[],
    callerCtx: CallerContext,
    hidden: ReadonlySet<string> = NO_MODELS,
): Record<string, unknown> {
    const stripped: Record<string, unknown> = {};
    for (const [modelName, value] of Object.entries(bag)) {
        if (!(modelName in classifications)) {
            console.warn(`[security] bag key '${modelName}' is not a known model — dropping`);
            continue;
        }
        if (hidden.has(modelName)) {
            stripped[modelName] = Array.isArray(value) ? [] : null;
            continue;
        }
        const rows = stripValue(modelName, value, tokens, callerCtx, hidden);
        stripped[modelName] = Array.isArray(rows) ? hideEmptyRows(rows) : rows;
    }
    return stripped;
}

export function stripValue(
    modelName: string,
    value: unknown,
    tokens: readonly Token[],
    callerCtx: CallerContext,
    hidden: ReadonlySet<string> = NO_MODELS,
): unknown {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) {
        return value.map(item => stripValue(modelName, item, tokens, callerCtx, hidden));
    }
    // A model position holds a row (or rows). A bare scalar there has no field
    // name to classify, so it cannot be tier-checked: drop it (fail-closed).
    if (typeof value !== 'object') {
        console.warn(`[security] scalar value under model '${modelName}' — dropping`);
        return null;
    }
    // An object that is not a plain row (a Date, Buffer, Map, class instance) has
    // no classified fields either: drop it the same way, and fail a Jest test that hits it.
    if (!isPlainRow(value)) {
        const message = `[security] non-row object under model '${modelName}' — dropping`;
        if (process.env.JEST_WORKER_ID !== undefined) throw new Error(message);
        console.warn(message);
        return null;
    }

    const obj = value;
    const tiers = classifications[modelName as keyof typeof classifications] as
        | Record<string, Tier>
        | undefined;
    if (!tiers) return null;

    const scopes = scopesHeld(modelName, obj, callerCtx);
    const rels = (relations[modelName as keyof typeof relations] ?? {}) as Record<
        string,
        { model: string; isList: boolean }
    >;

    const result: Record<string, unknown> = {};
    for (const [field, tier] of Object.entries(tiers)) {
        if (!(field in obj)) continue;
        // A field a file route serves leaves only through fileHandler (plan rule 7).
        if (isFileOnlyField(modelName, field)) continue;
        if (fieldVisible(tier, tokens, scopes)) {
            result[field] = obj[field];
        }
    }

    if ('_count' in obj && typeof obj._count === 'object' && obj._count !== null) {
        // Gate each relation count like a field: a count is in the whitelist only
        // for relations this view can actually see. Unknown relation keys drop
        // (fail-closed). Without this, `_count: { select: { rel: true } }` would
        // leak aggregate counts of relations the caller has no grant on.
        const counts = obj._count as Record<string, unknown>;
        const gated: Record<string, unknown> = {};
        for (const [relName, count] of Object.entries(counts)) {
            const rel = rels[relName];
            if (!rel || !relationVisible(rel.model, tokens, scopes)) continue;
            if (relName in obj && !rowsAlwaysShow(rel.model, obj[relName], tokens)) continue;
            gated[relName] = count;
        }
        if (Object.keys(gated).length > 0) result._count = gated;
    }

    for (const [relName, relInfo] of Object.entries(rels)) {
        if (!(relName in obj) || hidden.has(relInfo.model)) continue;
        // A relation whose target shows this view no field would leave only its row count.
        if (!modelVisible(tokens, relInfo.model)) continue;
        result[relName] = hideEmptyRows(stripValue(relInfo.model, obj[relName], tokens, callerCtx, hidden));
    }
    return result;
}

/**
 * A row the caller sees no field of reads as no row: dropped from a
 * list, `null` for a single relation, so its existence and count stay hidden.
 */
function hideEmptyRows(value: unknown): unknown {
    if (Array.isArray(value)) return value.filter(row => !isEmptyRow(row));
    return isEmptyRow(value) ? null : value;
}

function isEmptyRow(value: unknown): boolean {
    return typeof value === 'object' && value !== null && Object.keys(value).length === 0;
}

/**
 * Whether hideEmptyRows can hide none of the related rows: the target shows the
 * view a field that needs no scope, and every row selects one. It reads the
 * view and the select's shape, so an empty list keeps or drops its count the
 * same way as a list whose rows were all hidden.
 */
function rowsAlwaysShow(model: string, value: unknown, tokens: readonly Token[]): boolean {
    const tiers = classifications[model as keyof typeof classifications] as Record<string, Tier> | undefined;
    if (!tiers || !relationVisible(model, tokens, NO_SCOPES)) return false;
    const rows = Array.isArray(value) ? value : [value];
    return rows.every(row =>
        row === null ||
        (typeof row === 'object' &&
            Object.keys(row).some(
                field => field in tiers && !isFileOnlyField(model, field) && fieldVisible(tiers[field], tokens, NO_SCOPES),
            )),
    );
}

/**
 * Whether the caller can see a relation at all — true iff at least one JSON field
 * of the target model is visible under these tokens/scopes. A `_count` reveals no
 * more than the existence of the relation's rows, so it rides the same
 * visibility as the relation's least-sensitive visible field. Evaluated with the
 * parent row's scopes (an aggregate has no per-child row to resolve). Unknown
 * model → false (fail-closed).
 */
function relationVisible(
    targetModel: string,
    tokens: readonly Token[],
    scopes: ReadonlySet<Scope>,
): boolean {
    const tiers = classifications[targetModel as keyof typeof classifications] as
        | Record<string, Tier>
        | undefined;
    if (!tiers) return false;
    return Object.entries(tiers).some(
        ([field, tier]) => !isFileOnlyField(targetModel, field) && fieldVisible(tier, tokens, scopes),
    );
}

function isPlainRow(value: object): value is Record<string, unknown> {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
