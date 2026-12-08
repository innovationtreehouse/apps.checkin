/**
 * Keeps docs/ops/vendor-assumptions.md and the live vendor checks in step.
 * Reads both as text only, so it needs no vendor credentials.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
const REGISTER = join(REPO_ROOT, 'docs', 'ops', 'vendor-assumptions.md');
const LIVE_SUFFIX = /\.(shopify-live|shopify-checkout|qbo-live|gmail-live|workspace-live)\.ts$/;
const ID = /^(SHOP|QBO|GMAIL|GWS)-\d{2}$/;
const NON_FILE_CHECK = /^(unchecked|covered|manual): \S/;
const PENDING_CHECK = /^pending: group-sync\b/;
const FILE_CHECK = /^`[^`/]+`(, `[^`/]+`)*$/;
const TEST_TITLE = /\b(?:it|test)(?:\.(?:only|skip|fixme|fail))?\(\s*(["'`])(.*?)\1/g;
const TITLE_ID = /^\[([A-Z]+-\d+)\] /;

interface Row {
    id: string;
    check: string;
    cellCount: number;
}

function registerRows(markdown: string): Row[] {
    return markdown
        .split('\n')
        .filter((line) => /^\|\s*[A-Za-z]+-\d+\s*\|/.test(line))
        .map((line) => {
            const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
            return { id: cells[0], check: cells[cells.length - 1], cellCount: cells.length };
        });
}

function liveCheckFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
        if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) return [];
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return liveCheckFiles(path);
        return LIVE_SUFFIX.test(name) ? [path] : [];
    });
}

function testTitles(source: string): string[] {
    return [...source.matchAll(TEST_TITLE)].map((m) => m[2]);
}

const rows = registerRows(readFileSync(REGISTER, 'utf8'));
const files = [
    ...liveCheckFiles(join(REPO_ROOT, 'checkin-app', 'shopify-live')),
    ...liveCheckFiles(join(REPO_ROOT, 'packages')),
];
const idsByFile = new Map(
    files.map((f) => [
        basename(f),
        new Set(testTitles(readFileSync(f, 'utf8')).map((t) => TITLE_ID.exec(t)?.[1])),
    ]),
);

describe('vendor assumptions register drift', () => {
    it('finds the register rows and the live-check files', () => {
        expect(rows.length).toBeGreaterThan(0);
        expect(files.length).toBeGreaterThan(0);
    });

    it('gives every row a well-formed, unique ID and four cells', () => {
        expect(rows.filter((r) => r.cellCount !== 4).map((r) => r.id)).toEqual([]);
        const ids = rows.map((r) => r.id);
        expect(ids.filter((id) => !ID.test(id))).toEqual([]);
        expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    });

    it('starts every live-check test title with an ID the register holds', () => {
        const known = new Set(rows.map((r) => r.id));
        const bad = files.flatMap((f) =>
            testTitles(readFileSync(f, 'utf8'))
                .filter((t) => !known.has(TITLE_ID.exec(t)?.[1] ?? ''))
                .map((t) => `${basename(f)}: ${t}`),
        );
        expect(bad).toEqual([]);
    });

    it('gives every row a check in one of the register forms', () => {
        const bad = rows.filter(
            (r) =>
                !NON_FILE_CHECK.test(r.check) &&
                !FILE_CHECK.test(r.check) &&
                !(r.id.startsWith('GWS-') && PENDING_CHECK.test(r.check)),
        );
        expect(bad).toEqual([]);
    });

    it('backs every named check file with a test carrying the row ID', () => {
        const bad = rows
            .filter((r) => FILE_CHECK.test(r.check))
            .flatMap((r) =>
                [...r.check.matchAll(/`([^`]+)`/g)]
                    .map((m) => m[1])
                    .filter((file) => !idsByFile.get(file)?.has(r.id))
                    .map((file) => `${r.id} → ${file}`),
            );
        expect(bad).toEqual([]);
    });
});
