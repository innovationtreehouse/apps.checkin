import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { TRANSITIONS as PROCESS_TX } from '../../membership/lifecycle';

/**
 * Ratchet: no machine-column write outside the declared helpers, flag-only writes included.
 *
 * Scans src/ for every Prisma write that sets a machine column on OrgMembershipProcess or
 * Program, or whose data the scan cannot read (a variable or a spread), and fails on any
 * (file, table) whose count isn't what ALLOWLIST says. Raw SQL updates of OrgMembership and
 * ProgramParticipant count too: the sealed client refuses their machine columns through
 * Prisma's model methods, and `$executeRaw` is the one path it leaves open.
 *
 * Declared, so not counted:
 * - OrgMembershipProcess: a status write that is a CAS on the table (`...fromWhere(<from>)`
 *   or a StateSet's `...x.where`), or a create landing on a ∅-entry state.
 * - Program: the program PATCH writer and the daily sale sweep, the sale lifecycle's guard sites,
 *   each at the exact count PROGRAM_WRITERS pins.
 *
 * Exact counts both ways: a new raw write fails, and so does a row left behind
 * after its writes moved onto a helper.
 *
 * ponytail: a regex scan, not a type-aware one — a spread beside a declared write is
 * not inspected. Upgrade to a ts-morph walk if that bites.
 */

const SRC = join(__dirname, '../../..'); // .../src

/** Tables whose model-method writes the scan reads. */
type ScannedTable = 'OrgMembershipProcess' | 'Program';
type Table = ScannedTable | 'OrgMembership' | 'ProgramParticipant';
type Entry = { file: string; table: Table; count: number; reason: string };

const MACHINE_COLUMNS: Record<ScannedTable, readonly string[]> = {
    OrgMembershipProcess: ['status', 'contractSignedAt', 'bgConsentAt', 'bgClearedAt', 'paidAt'],
    Program: ['phase', 'enrollmentStatus', 'offSaleAt', 'saleEndedAt'],
};

/** The sale lifecycle's writers (programs/saleState.ts TRANSITIONS guard sites) and their Program write counts. */
const PROGRAM_WRITERS: Record<string, number> = { 'lib/programs/update.ts': 1, 'lib/programs/saleSweep.ts': 1 };
const programWriterKey = (key: string) => key.endsWith('|Program') && key.slice(0, -'|Program'.length) in PROGRAM_WRITERS;

/** Files that own status writes by design, or never run in prod. */
const EXEMPT = new Set([
    'lib/dev/seed-helpers.ts', // dev seed macros
    'lib/dev/seedScenario.ts', // dev seed scenario
    'lib/dev/seedStates.ts', // dev seed states
]);

const ALLOWLIST: Entry[] = [
    { file: 'app/api/membership/request-payment-plan/route.ts', table: 'OrgMembershipProcess', count: 1, reason: 'data spread; slice 2 declares it' },
    { file: 'app/api/programs/[id]/sync-shopify/route.ts', table: 'Program', count: 1, reason: 'spread of Shopify ids and stock bookkeeping; no sale column' },
    { file: 'app/api/programs/route.ts', table: 'Program', count: 2, reason: 'create spreads the name fields, then stores Shopify ids; the sale starts at its schema defaults' },
    { file: 'lib/programs/nextRun.ts', table: 'Program', count: 1, reason: 'next-run create spreads the name fields; the sale starts at its schema defaults' },
    { file: 'lib/finance/reconcile/wonDispute.ts', table: 'OrgMembershipProcess', count: 1, reason: 'flag-only bgClearedAt release on a held step, under its row lock, so settle judges the check again' },
    { file: 'lib/membership/checkStarted.ts', table: 'OrgMembershipProcess', count: 1, reason: 'flag-only bgConsentAt stamp on a waiting check review' },
    { file: 'lib/membership/payment.ts', table: 'OrgMembershipProcess', count: 1, reason: 'flag-only or unreadable write; slice 2 declares it' },
    { file: 'lib/membership/settleHouseholdBg.ts', table: 'OrgMembershipProcess', count: 1, reason: 'flag-only bgClearedAt stamp on a waiting step' },
    { file: 'lib/membership/trackHeal.ts', table: 'OrgMembershipProcess', count: 1, reason: 'the track heal: one track column from a typed helper, never a machine column' },
    { file: 'lib/shopify/stock.ts', table: 'Program', count: 2, reason: 'stock bookkeeping passed as data; no sale column' },
    { file: 'test-helpers/heldApplication.ts', table: 'OrgMembershipProcess', count: 1, reason: 'test fixture: an application held by check reviews, a state no app code writes' },
];

const CALL = /\b(orgMembershipProcess|program)\.(update|updateMany|upsert|create|createMany)\s*\(/g;
const NESTED = /\b(program|orgMembershipProcess|processes)\s*:\s*\{\s*(create|createMany|upsert|update|updateMany|connectOrCreate)\s*:/g;
const RAW = /UPDATE\s+"(ProgramParticipant|OrgMembership|OrgMembershipProcess|Program)"/g;

/** The balanced `(...)`/`{...}` block opening at `open`, exclusive of the delimiters. */
function block(src: string, open: number): string {
    const pair: Record<string, string> = { '(': ')', '{': '}' };
    const close = pair[src[open]];
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === src[open]) depth++;
        else if (src[i] === close && --depth === 0) return src.slice(open + 1, i);
    }
    return src.slice(open + 1);
}

/** Drop the read-only clauses so `status` inside them doesn't count as a write. */
function writePart(args: string): string {
    let out = args;
    for (const key of ['where', 'select', 'include']) {
        const re = new RegExp(`\\b${key}\\s*:\\s*\\{`);
        let m: RegExpExecArray | null;
        while ((m = re.exec(out))) {
            const open = m.index + m[0].length - 1;
            out = out.slice(0, m.index) + out.slice(open + block(out, open).length + 2);
        }
    }
    return out;
}

const setsColumn = (args: string, columns: readonly string[]) =>
    new RegExp(`\\b(${columns.join('|')})\\b\\s*[:,}]`).test(writePart(args));

/** Data the scan cannot read: `data: x`, shorthand `data`, or a spread. */
const opaqueData = (args: string) => {
    const write = writePart(args);
    return /\.\.\./.test(write) || /\b(data|create|update)\s*(?:[,}]|:\s*[^\s{])/.test(write);
};

const touchesMachine = (args: string, table: ScannedTable) => setsColumn(args, MACHINE_COLUMNS[table]) || opaqueData(args);

/** Statuses an OrgMembershipProcess may be created at: the ∅-edges' targets. */
const PROCESS_ENTRY = new Set<string>(PROCESS_TX.filter((t) => t.from === '∅').map((t) => t.to));

/** A process write the table already declares: a fromWhere CAS, or a create onto an entry state. */
function declaredProcessWrite(method: string, args: string): boolean {
    if (!setsColumn(args, ['status'])) return false;
    if (/\bfromWhere\(|\.\.\.\s*\w+\.where\b/.test(args)) return true;
    const status = /\bstatus\s*:\s*["'](\w+)["']/.exec(writePart(args))?.[1];
    return method === 'create' && status !== undefined && PROCESS_ENTRY.has(status);
}
const tableOf = (name: string): ScannedTable => (name === 'program' ? 'Program' : 'OrgMembershipProcess');

function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) return name === '__tests__' || name === 'generated' ? [] : files(p);
        return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
    });
}

function scan(): Map<string, number> {
    const counts = new Map<string, number>();
    const bump = (file: string, table: Table) => {
        counts.set(`${file}|${table}`, (counts.get(`${file}|${table}`) ?? 0) + 1);
    };
    for (const path of files(SRC)) {
        const file = relative(SRC, path);
        if (EXEMPT.has(file)) continue;
        const src = readFileSync(path, 'utf8');
        for (const m of src.matchAll(CALL)) {
            const args = block(src, m.index! + m[0].length - 1);
            const table = tableOf(m[1]);
            if (table === 'OrgMembershipProcess' && declaredProcessWrite(m[2], args)) continue;
            if (touchesMachine(args, table)) bump(file, table);
        }
        for (const m of src.matchAll(NESTED)) {
            const open = src.indexOf('{', m.index! + m[0].length);
            if (open !== -1 && setsColumn(block(src, open), MACHINE_COLUMNS[tableOf(m[1])])) bump(file, tableOf(m[1]));
        }
        for (const m of src.matchAll(RAW)) bump(file, m[1] as Table);
    }
    return counts;
}

describe('no raw machine-column writes', () => {
    it('every machine-column write is in a declared helper or on the allowlist, at its exact count', () => {
        const found = Object.fromEntries([...scan()].filter(([key]) => !programWriterKey(key)).sort());
        const allowed = Object.fromEntries(ALLOWLIST.map((e) => [`${e.file}|${e.table}`, e.count]).sort());
        expect(found).toEqual(allowed);
    });

    it('the scanner sees a status write and ignores a status read', () => {
        const status = ['status'];
        expect(setsColumn(`{ where: { id, status: "ACTIVE" }, data: { status: "REVOKED" } }`, status)).toBe(true);
        expect(setsColumn(`{ where: { id, status: "ACTIVE" }, data: { isVolunteerFamily: true } }`, status)).toBe(false);
        expect(setsColumn(`{ where: { householdId }, create: { householdId }, update: {}, select: { id: true, status: true } }`, status)).toBe(false);
        expect(setsColumn(`{ data: { paidAt: now, ...payMeta, status: activating ? "ACTIVE" : "X" } }`, status)).toBe(true);
        expect(setsColumn(`{ data: { status } }`, status)).toBe(true);
        expect(declaredProcessWrite('updateMany', `{ where: { id, ...fromWhere("INTAKE") }, data: { status: "X" } }`)).toBe(true);
        expect(declaredProcessWrite('updateMany', `{ where: { id, ...awaitingBgReview.where }, data: { status: "X" } }`)).toBe(true);
        expect(declaredProcessWrite('create', `{ data: { kind: "INITIAL", status: "INTAKE" } }`)).toBe(true);
        expect(declaredProcessWrite('create', `{ data: { kind: "INITIAL", status: "ACTIVE" } }`)).toBe(false);
        expect(declaredProcessWrite('update', `{ where: { id }, data: { status: "BLOCKED" } }`)).toBe(false);
        expect(declaredProcessWrite('updateMany', `{ where: { id, ...fromWhere("INTAKE") }, data: { paidAt: now } }`)).toBe(false);
    });

    it('the scanner counts a flag-only write and data it cannot read', () => {
        const flagOnly = `{ where: { id, paidAt: null }, data: { paidAt: now } }`;
        expect(touchesMachine(flagOnly, 'OrgMembershipProcess')).toBe(true);
        expect(declaredProcessWrite('updateMany', flagOnly)).toBe(false);
        expect(touchesMachine(`{ where: { id }, data }`, 'OrgMembershipProcess')).toBe(true);
        expect(touchesMachine(`{ where: { id }, data: paidData }`, 'OrgMembershipProcess')).toBe(true);
        expect(touchesMachine(`{ where: { id }, data: { ...x } }`, 'OrgMembershipProcess')).toBe(true);
        expect(touchesMachine(`{ where: { id }, data: { orgMembershipId: keepId } }`, 'OrgMembershipProcess')).toBe(false);
    });

    it('the scanner counts a raw SQL update of a sealed table', () => {
        expect([...'await tx.$executeRaw`UPDATE "ProgramParticipant" SET status = \'ACTIVE\'`'.matchAll(RAW)].map((m) => m[1])).toEqual(['ProgramParticipant']);
    });

    it('each declared sale writer makes exactly its pinned number of Program writes', () => {
        const found = Object.fromEntries([...scan()].filter(([key]) => programWriterKey(key)).map(([key, n]) => [key.slice(0, -'|Program'.length), n]));
        expect(found).toEqual(PROGRAM_WRITERS);
    });

});
