import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * ENROLLED_PARTICIPANT drift guard (lib/person/filters.ts) for the
 * enrollment-status filter.
 *
 * A WITHDRAWN ProgramParticipant row stays in the table as history. A read that
 * filters by nothing but programId/personId counts that row as an enrollment:
 * the person stays on rosters, capacity counts, compliance lists, and their scan
 * still resolves to the program's events. This test finds every ProgramParticipant
 * read in src/app, src/lib and src/security and requires each one to either filter on status in
 * its own query (ENROLLED_PARTICIPANT, a status literal, or an enrollmentState
 * STATES/fromWhere definition), or be named in ALLOWLIST with a reviewed reason.
 *
 * What counts as a site:
 *   1. A list/count call on the delegate:
 *        prisma|tx|db.programParticipant.findMany|findFirst|count|aggregate|groupBy(...)
 *      findUnique and the single-row writes take the composite key of one known
 *      row.
 *   2. A nested read through a ProgramParticipant relation (Person.programParticipants,
 *      Program.participants): `<rel>: true`, or `<rel>: { ... }` whose body selects,
 *      includes, filters (`where:`) or quantifies (`some:`/`every:`/`none:`). An
 *      object without any of those is not a Prisma relation config (a TS type, a
 *      response field) and is skipped.
 *
 * A `status: true` select is not a filter; only a status condition counts.
 *
 * Two assertions: no unlisted unfiltered site, and no stale allowlist entry.
 */

const SRC = join(__dirname, '..');
const ROOTS = ['app', 'lib', 'security'].map((d) => join(SRC, d));

/**
 * Files whose ProgramParticipant reads deliberately include WITHDRAWN rows.
 * Rule: a read that decides who is enrolled now filters; a read that settles
 * money, audits history, or targets one row by its order or key does not.
 */
const ALLOWLIST: Record<string, string> = {
    // ── money: an order or refund must still find the row it paid for ─────────
    'lib/finance/reconcile/program.ts': 'Payment reconciler: matches Shopify orders to enrollment rows by order id. A withdrawn row keeps its shopifyOrderId, and a late order or refund must still land on it rather than read as unmatched.',
    'lib/finance/reconcile/reversals.ts': 'Refund/chargeback reconciler: matches by shopifyOrderId. A late refund on a withdrawn row must attach to it rather than delete it.',
    'lib/finance/paymentPlanHistory.ts': 'Payment-plan decision history: an approved or refused request stays decided after the place is withdrawn.',
    'lib/finance/matchAudit.ts': 'Order-match audit: a historical report over which orders claimed which enrollments. A withdrawn row still claimed its order.',
    'app/api/finance-ops/s-read/match-audit/track/route.ts': 'Order-claim check: "has any enrollment claimed this order". A withdrawn row still holds its order; filtering it would report the order unmatched.',

    // ── sweeps that must see every row ────────────────────────────────────────
    'lib/lifecycleDrift.ts': 'Invariant scanner and auto-heal over every enrollment row. It must see a WITHDRAWN row to check the invariants on it.',

    // ── history and identity tooling ──────────────────────────────────────────
    'lib/person/merge/plan.ts': 'Person merge plan: moves every enrollment row, withdrawn ones included, so history follows the surviving person.',
    'app/api/membership-ops/people/merge/analyze/route.ts': 'Person merge analysis: shows every enrollment row the merge will move, withdrawn ones included.',

    // ── reservations ──────────────────────────────────────────────────────────
    'lib/programs/reservations.ts': 'Reservations: the carry-over list reads the previous run\'s whole roster (a withdrawn person may be ticked back in), and the reserve, confirm and decline checks read one row by its key to tell a withdrawn place from a reserved or confirmed one.',
    'lib/sync/desiredState.ts': 'List sync: "carried over" means any row on the previous run (a withdrawn person may be ticked back in), and the hand-over check reads the next run\'s rows against this run\'s roster. The run\'s own places filter with ENROLLED_PARTICIPANT.',

    // ── dev-only tooling ──────────────────────────────────────────────────────
    'app/api/dev/shopify/orders-paid/route.ts': 'Dev-only mock-webhook firer (isDevInstance gated). Reads the rows named in the request body. No production effect.',
};

function walk(dir: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
            if (!['node_modules', 'generated', '__tests__'].includes(e.name)) walk(full, out);
        } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
            out.push(full);
        }
    }
    return out;
}

/** `src` with comments blanked to spaces, same length, so indexes still line up. */
function maskComments(s: string): string {
    const out = s.split('');
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        const d = s[i + 1];
        if (c === '/' && d === '/') {
            while (i < s.length && s[i] !== '\n') out[i++] = ' ';
        } else if (c === '/' && d === '*') {
            const end = s.indexOf('*/', i + 2);
            const stop = end < 0 ? s.length : end + 2;
            while (i < stop) {
                if (s[i] !== '\n') out[i] = ' ';
                i++;
            }
        } else if (c === "'" || c === '"' || c === '`') {
            i++;
            while (i < s.length && s[i] !== c) {
                if (s[i] === '\\') i++;
                i++;
            }
        }
    }
    return out.join('');
}

/** Index just past the string literal opening at `i`. */
function skipString(s: string, i: number): number {
    const q = s[i];
    i++;
    while (i < s.length && s[i] !== q) {
        if (s[i] === '\\') i++;
        i++;
    }
    return i + 1;
}

/** The bracketed literal opening at `start` (`{` or `[`), skipping strings so a quoted brace can't unbalance it. */
function captureAt(s: string, start: number): string | null {
    const open = s[start];
    if (open !== '{' && open !== '[') return null;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    for (let i = start; i < s.length; i++) {
        const c = s[i];
        if (c === "'" || c === '"' || c === '`') {
            i = skipString(s, i) - 1;
            continue;
        }
        if (c === open) depth++;
        else if (c === close && --depth === 0) return s.slice(start, i + 1);
    }
    return null;
}

/** Index of the first non-whitespace character at or after `i`. */
const skipSpace = (s: string, i: number): number => i + (s.slice(i).match(/^\s*/)?.[0].length ?? 0);

/** The top-level `key: value` pairs of an object literal, nested literals kept whole. */
function topLevelEntries(obj: string): { key: string; value: string }[] {
    const parts: string[] = [];
    let depth = 0;
    let from = 1;
    for (let i = 1; i < obj.length - 1; i++) {
        const c = obj[i];
        if (c === "'" || c === '"' || c === '`') {
            i = skipString(obj, i) - 1;
            continue;
        }
        if ('{[('.includes(c)) depth++;
        else if ('}])'.includes(c)) depth--;
        else if (c === ',' && depth === 0) {
            parts.push(obj.slice(from, i));
            from = i + 1;
        }
    }
    parts.push(obj.slice(from, obj.length - 1));
    return parts
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
            const m = /^([A-Za-z_$][\w$]*)\s*:/.exec(p);
            return m ? { key: m[1], value: p.slice(m[0].length).trim() } : { key: '', value: p };
        });
}

const STATUS_FILTER_RE = /ENROLLED_PARTICIPANT|fromWhere|STATES\b/;
const COMBINATORS = new Set(['AND', 'OR', 'NOT']);

/**
 * Whether a where clause filters on the ProgramParticipant's own status: a status
 * condition, ENROLLED_PARTICIPANT spread, or an enrollmentState STATES/fromWhere
 * term at its top level, in any term of a top-level AND/NOT, or in every branch
 * of a top-level OR, since one unfiltered branch lets any status through. A status
 * key nested under a relation (`program: { status: ... }`) filters the related row, not this one.
 */
function filtersOwnStatus(where: string): boolean {
    if (!where.startsWith('{')) return STATUS_FILTER_RE.test(where);
    return topLevelEntries(where).some(({ key, value }) => {
        if (key === 'status') return !/^true\b/.test(value);
        if (!key) return STATUS_FILTER_RE.test(value);
        if (COMBINATORS.has(key)) {
            const terms = value.startsWith('[') ? topLevelEntries(value).map((e) => e.value) : [value];
            return key === 'OR' ? terms.every(filtersOwnStatus) : terms.some(filtersOwnStatus);
        }
        return false;
    });
}

/** The value of an object literal's top-level `key`, or null. */
const valueOf = (obj: string, key: string): string | null => topLevelEntries(obj).find((e) => e.key === key)?.value ?? null;

const CALL_RE = /\b(?:prisma|tx|db)\.programParticipant\.(?:findMany|findFirst|count|aggregate|groupBy)\s*\(/g;
const RELATION_RE = /\b(?:programParticipants|participants)\s*:\s*(true|\{)/g;
const RELATION_CONFIG_KEYS = new Set(['select', 'include', 'where', 'some', 'every', 'none']);
const QUANTIFIERS = ['some', 'every', 'none'];

/** Whether one source file holds an unfiltered ProgramParticipant read. */
function hasUnfilteredRead(src: string): boolean {
    let m: RegExpExecArray | null;

    CALL_RE.lastIndex = 0;
    while ((m = CALL_RE.exec(src))) {
        const args = captureAt(src, skipSpace(src, m.index + m[0].length));
        const where = args && valueOf(args, 'where');
        if (!where || !filtersOwnStatus(where)) return true;
    }

    RELATION_RE.lastIndex = 0;
    while ((m = RELATION_RE.exec(src))) {
        if (m[1] === 'true') return true;
        const obj = captureAt(src, m.index + m[0].length - 1);
        if (!obj) continue;
        const keys = topLevelEntries(obj).map((e) => e.key);
        if (!keys.some((k) => RELATION_CONFIG_KEYS.has(k))) continue;
        const bodies = [valueOf(obj, 'where'), ...QUANTIFIERS.map((q) => valueOf(obj, q))].filter((b): b is string => b !== null);
        if (!bodies.some(filtersOwnStatus)) return true;
    }
    return false;
}

function scan(): Set<string> {
    const hits = new Set<string>();
    for (const file of ROOTS.flatMap((r) => walk(r))) {
        if (hasUnfilteredRead(maskComments(readFileSync(file, 'utf8')))) hits.add(relative(SRC, file).split(sep).join('/'));
    }
    return hits;
}

describe('drift guard scanner', () => {
    it.each([
        ['an ENROLLED_PARTICIPANT spread', 'prisma.programParticipant.findMany({ where: { programId, ...ENROLLED_PARTICIPANT } })'],
        ['a status literal', 'tx.programParticipant.count({ where: { programId, status: "ACTIVE" } })'],
        ['a status term in every OR branch', 'db.programParticipant.findFirst({ where: { personId, OR: [fromWhere("ACTIVE"), fromWhere("WITHDRAWN")] } })'],
        ['a status term in one AND term', 'db.programParticipant.findFirst({ where: { AND: [{ personId }, { status: "ACTIVE" }] } })'],
        ['a filtered quantifier', 'prisma.person.findMany({ where: { programParticipants: { some: { programId, ...ENROLLED_PARTICIPANT } } } })'],
        ['a filtered relation select', 'prisma.program.findMany({ select: { participants: { where: ENROLLED_PARTICIPANT, select: { personId: true } } } })'],
    ])('passes %s', (_, src) => {
        expect(hasUnfilteredRead(src)).toBe(false);
    });

    it.each([
        ['a read with no where', 'prisma.programParticipant.findMany({ select: { personId: true } })'],
        ['a status key nested under a relation', 'prisma.programParticipant.findMany({ where: { programId, program: { status: "ACTIVE" } } })'],
        ['a status: true select', 'prisma.programParticipant.findMany({ where: { programId }, select: { status: true } })'],
        ['a status filter only in a later call', 'prisma.programParticipant.findMany(args); prisma.event.findMany({ where: { status: "ACTIVE" } })'],
        ['a relation filtered only on the related program', 'prisma.person.findMany({ include: { programParticipants: { where: { program: { status: "ACTIVE" } } } } })'],
        ['a status term in only one OR branch', 'db.programParticipant.findFirst({ where: { personId, OR: [{ status: "PENDING" }, { shopifyOrderId }] } })'],
        ['a bare relation include', 'prisma.person.findMany({ include: { programParticipants: true } })'],
    ])('flags %s', (_, src) => {
        expect(hasUnfilteredRead(src)).toBe(true);
    });
});

describe('ENROLLED_PARTICIPANT drift guard', () => {
    const flagged = [...scan()];
    const known = new Set(Object.keys(ALLOWLIST));

    it('no unfiltered ProgramParticipant read outside the ALLOWLIST', () => {
        // A new one must filter on status (spread ENROLLED_PARTICIPANT), or be
        // added to ALLOWLIST with a reviewed reason.
        expect(flagged.filter((f) => !known.has(f)).sort()).toEqual([]);
    });

    it('has no stale allowlist entry', () => {
        const live = new Set(flagged);
        expect([...known].filter((f) => !live.has(f)).sort()).toEqual([]);
    });
});
