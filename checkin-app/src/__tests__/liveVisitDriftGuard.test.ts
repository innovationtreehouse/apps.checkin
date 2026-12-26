import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { countProblems, type Allowlist } from '../../test-support/exactCounts';

/**
 * LIVE_VISIT drift guard (lib/visit/filters.ts): a source scanner over every
 * Visit query.
 *
 * A deleted Visit is a TOMBSTONE, not a removed row: `deletedAt` gets set and
 * the row survives (reviewable, reversible). Any code that lists, counts, or
 * aggregates visits without routing through LIVE_VISIT silently resurrects
 * deleted visits — into the live-attendance roster, derived hours, the
 * one-open-visit guards — the day someone deletes one. This test greps every
 * Visit-query site in src/app + src/lib and asserts each one references
 * LIVE_VISIT / deletedAt in its own query context, or is named in the
 * ALLOWLIST with a reviewed justification.
 *
 * Unlike merge tombstones (which hold real resources a sweep must release),
 * a deleted visit holds nothing — so sweeps and reconcilers filter too, and
 * this ALLOWLIST is expected to stay near-empty. Its counts are exact: a new
 * unfiltered site fails, and so does a removed one. `findUnique`/`findUniqueOrThrow`
 * are excluded for the same boundary reason as the Person guard: a one-row
 * fetch by unique key can't leak a tombstone into a list or a count — but the
 * caller owns rejecting a tombstoned row where it matters (the route
 * pre-checks do this explicitly).
 */

const SRC = join(__dirname, '..');

const ALLOWLIST: Allowlist = {
    'app/api/facility/visits/route.ts': [1, 'Visit History: `where` comes from visitLog.ts, which spreads LIVE_VISIT into every view but `withRemoved`, the one that lists removed visits so they can be restored.'],
    'app/api/facility/visits/count/route.ts': [1, 'Counts the rows Visit History lists, under the same visitLog.ts `where`.'],
    'app/api/facility/trends/route.ts': [1, 'Scanner is textually blind to the variable-held where: the findMany passes `whereClause`, which is built a few lines up WITH `deletedAt: null`.'],
    'lib/attendance/boardMonthlyReport.ts': [1, 'The Board\'s monthly report names the visit behind each event it lists by id; an event that happened stays reported after its visit is removed.'],
    'app/api/membership-ops/people/merge/analyze/route.ts': [1, 'Merge PREVIEW: `_count.visits` counts the rows the merge will move, and a merge moves tombstoned visits with the person (provenance travels). Filtering would understate the preview against the actual move.'],
    'lib/person/merge/execute.ts': [1, 'The merge itself: tombstoned visits travel with the person, same rule the PREVIEW counts by — filtering would strand them on the merged-away tombstone.'],
    'lib/programs/events.ts': [2, 'Event cancel nulls `associatedEventId` on every visit pointing at the doomed event, tombstoned included — the FK must clear or the event delete fails, and the tombstone keeps its own times either way.'],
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

/** Capture the object literal at/after `from`, skipping strings & comments. */
function captureObject(s: string, from: number): { text: string; end: number } | null {
    let i = s.indexOf('{', from);
    if (i < 0) return null;
    const start = i;
    let depth = 0;
    for (; i < s.length; i++) {
        const c = s[i];
        const d = s[i + 1];
        if (c === '/' && d === '/') {
            i = s.indexOf('\n', i);
            if (i < 0) i = s.length;
            continue;
        }
        if (c === '/' && d === '*') {
            i = s.indexOf('*/', i + 2);
            i = i < 0 ? s.length : i + 1;
            continue;
        }
        if (c === "'" || c === '"' || c === '`') {
            const q = c;
            i++;
            while (i < s.length && s[i] !== q) {
                if (s[i] === '\\') i++;
                i++;
            }
            continue;
        }
        if (c === '{') depth++;
        else if (c === '}') {
            depth--;
            if (depth === 0) return { text: s.slice(start, i + 1), end: i + 1 };
        }
    }
    return null;
}

// A direct list/count/bulk-write call on the Visit delegate. A bulk write is in
// scope for the same reason a read is: an unpredicated `updateMany`/`deleteMany`
// rewrites or removes tombstoned rows. findUnique(OrThrow) and single-row
// update/delete are deliberately absent — see the boundary note in the header.
const VISIT_CALL_RE = /\b(?:prisma|tx|db)\.visit\.(findMany|findFirst|count|aggregate|groupBy|updateMany|deleteMany)\s*\(/g;

// A nested pull of Visit rows through another model's query — `visits: true`
// or `visits: { ... }`. Unlike the Person guard's relation class, ANY nested
// visits pull is a list (the relation is one-to-many), so there is no
// pure-filter shape to exempt: it must carry the filter in its own config.
const VISITS_RELATION_RE = /\bvisits\s*:\s*(true|\{)/g;

// KEYHOLDER_IN_BUILDING (lib/visit/filters.ts) spreads LIVE_VISIT.
const FILTERED_RE = /LIVE_VISIT|deletedAt|KEYHOLDER_IN_BUILDING/;

function scan(): Map<string, number[]> {
    const hits = new Map<string, number[]>();
    for (const file of walk(SRC)) {
        const src = readFileSync(file, 'utf8');
        const rel = relative(SRC, file).split(sep).join('/');
        const lines: number[] = [];
        const hit = (index: number) => lines.push(src.slice(0, index).split('\n').length);

        VISIT_CALL_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = VISIT_CALL_RE.exec(src))) {
            const parenIndex = m.index + m[0].length - 1; // the call's own '('
            const args = captureObject(src, parenIndex);
            const scopeText = args ? args.text : src.slice(m.index, m.index + 200);
            if (!FILTERED_RE.test(scopeText)) hit(m.index);
        }

        VISITS_RELATION_RE.lastIndex = 0;
        while ((m = VISITS_RELATION_RE.exec(src))) {
            if (m[1] === 'true') { hit(m.index); continue; }
            const obj = captureObject(src, m.index);
            if (!obj) continue;
            // Query-shaped configs only — a `visits: { id: number }[]` TYPE
            // literal carries none of these keys and is not a data pull.
            if (!/\b(?:where|select|include|orderBy|take)\s*:/.test(obj.text)) continue;
            if (!FILTERED_RE.test(obj.text)) hit(m.index);
        }
        if (lines.length) hits.set(rel, lines.sort((a, b) => a - b));
    }
    return hits;
}

describe('LIVE_VISIT drift guard', () => {
    it('unfiltered Visit-query sites appear only where ALLOWLIST says, at its exact counts', () => {
        expect(countProblems(scan(), ALLOWLIST,
            'Spread LIVE_VISIT into its where, or raise the ALLOWLIST count with a reviewed justification.')).toEqual([]);
    });
});
