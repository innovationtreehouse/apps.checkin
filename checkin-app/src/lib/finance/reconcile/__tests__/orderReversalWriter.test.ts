import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * recordReversal is the only code that inserts into OrderReversal. It takes the
 * order's reversal lock before inserting, which keeps a refund ordered against an
 * activation in flight; a second writer could skip that lock.
 */

const SRC = join(__dirname, '..', '..', '..', '..');
const WRITER = 'lib/finance/reconcile/exceptions.ts';
const WRITE = /\borderReversal\s*\.\s*(create|createMany|createManyAndReturn|upsert|update|updateMany|updateManyAndReturn)\b|INSERT\s+INTO\s+"?OrderReversal"?/gi;

function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return name === '__tests__' || name === 'generated' ? [] : sourceFiles(path);
        return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
}

test('no file but exceptions.ts writes OrderReversal', () => {
    const writers = sourceFiles(SRC).filter((f) => readFileSync(f, 'utf8').match(WRITE)).map((f) => relative(SRC, f));
    expect(writers).toEqual([WRITER]);
});

test('in exceptions.ts, the one write sits inside recordReversal', () => {
    const text = readFileSync(join(SRC, WRITER), 'utf8');
    const writes = [...text.matchAll(WRITE)];
    expect(writes).toHaveLength(1);
    const start = text.indexOf('export async function recordReversal(');
    const end = text.indexOf('\nexport ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(writes[0].index).toBeGreaterThan(start);
    expect(writes[0].index).toBeLessThan(end === -1 ? text.length : end);
});
