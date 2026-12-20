import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * recordReversal is the only code that inserts into OrderReversal. It takes the
 * order's reversal lock before writing, which keeps a refund ordered against an
 * activation in flight; a second writer could skip that lock. The one other writer,
 * clearWonDispute, only clears a row under the same lock.
 */

const SRC = join(__dirname, '..', '..', '..', '..');
const WRITER = 'lib/finance/reconcile/exceptions.ts';
const CLEARER = 'lib/finance/reconcile/wonDispute.ts';
const WRITE = /\borderReversal\s*\.\s*(create|createMany|createManyAndReturn|upsert|update|updateMany|updateManyAndReturn)\b|INSERT\s+INTO\s+"?OrderReversal"?/gi;

function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return name === '__tests__' || name === 'generated' ? [] : sourceFiles(path);
        return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
}

/** The writes in `file`, each checked to sit inside `fn`. */
function writesInside(file: string, fn: string): string[] {
    const text = readFileSync(join(SRC, file), 'utf8');
    const start = text.indexOf(`export async function ${fn}(`);
    const end = text.indexOf('\nexport ', start + 1);
    expect(start).toBeGreaterThan(-1);
    return [...text.matchAll(WRITE)].map((w) => {
        expect(w.index).toBeGreaterThan(start);
        expect(w.index).toBeLessThan(end === -1 ? text.length : end);
        return w[1];
    });
}

test('no file but exceptions.ts and wonDispute.ts writes OrderReversal', () => {
    const writers = sourceFiles(SRC).filter((f) => readFileSync(f, 'utf8').match(WRITE)).map((f) => relative(SRC, f)).sort();
    expect(writers).toEqual([WRITER, CLEARER].sort());
});

test('in exceptions.ts, every write sits inside recordReversal', () => {
    expect(writesInside(WRITER, 'recordReversal')).toEqual(['createMany', 'updateMany']);
});

test('in wonDispute.ts, the one write is an update inside clearWonDispute', () => {
    expect(writesInside(CLEARER, 'clearWonDispute')).toEqual(['update']);
});
