/**
 * @jest-environment node
 */
/**
 * Visit History over a real database: every visit is reachable by paging, by name and by
 * date, with no visit skipped or repeated between pages, and the count matches the rows.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { GET } from '@/app/api/facility/visits/route';
import { GET as COUNT } from '@/app/api/facility/visits/count/route';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import prisma from '@/lib/prisma';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = `visit-paging-${Date.now()}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIRST = Date.parse('2025-01-01T18:00:00Z');

type Row = { id: number; personId: number; arrivedAt: string; deletedAt?: string | null };
type Remover = { id: number; name: string };
type Answer = { visits: Row[] | { Visit: Row[]; Person: Remover[] } };

let annId: number;
let zedId: number;

async function read(query: Record<string, string>): Promise<{ rows: Row[]; people: Remover[]; total: number }> {
    const request = (path: string) => new Request(`http://localhost${path}?${new URLSearchParams(query)}`) as unknown as NextRequest;
    const list = await GET(request('/api/facility/visits'));
    const count = await COUNT(request('/api/facility/visits/count'));
    expect([list.status, count.status]).toEqual([200, 200]);
    const { visits } = await list.json() as Answer;
    const { total } = await count.json() as { total: number };
    return Array.isArray(visits) ? { rows: visits, people: [], total } : { rows: visits.Visit, people: visits.Person, total };
}

/** Every row of the pages a query fills, in order. */
async function readAll(query: Record<string, string>): Promise<Row[]> {
    const { total } = await read(query);
    const rows: Row[] = [];
    for (let page = 1; page <= Math.ceil(total / 50); page++) rows.push(...(await read({ ...query, page: String(page) })).rows);
    expect(rows).toHaveLength(total);
    return rows;
}

const dayOf = (n: number) => new Date(FIRST + n * DAY).toISOString().slice(0, 10);

beforeAll(async () => {
    const person = (name: string) => fixtureClient.person.create({
        data: { email: `${name}-${TAG}@example.com`, name: `${name} ${TAG}`, isHouseholdLead: true, household: { create: { name: TAG } } },
    });
    annId = (await person('Ann')).id;
    zedId = (await person('Zed')).id;
    const visit = (personId: number, day: number) => ({ personId, arrivedAt: new Date(FIRST + day * DAY), departedAt: new Date(FIRST + day * DAY + HOUR) });
    // Ann comes daily for 110 days. Zed's 20 visits all share one arrival time, later than hers.
    await prisma.visit.createMany({
        data: [...Array.from({ length: 110 }, (_, day) => visit(annId, day)), ...Array.from({ length: 20 }, () => visit(zedId, 200))],
    });
    const oldest = await prisma.visit.findFirstOrThrow({ where: { personId: annId }, orderBy: { arrivedAt: 'asc' } });
    await prisma.visit.update({ where: { id: oldest.id }, data: { deletedAt: new Date(), deletedById: zedId } });
});

beforeEach(() => {
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: annId, isBoardMember: true } });
});

afterAll(async () => {
    await prisma.visit.deleteMany({ where: { personId: { in: [annId, zedId] } } });
    await prisma.person.deleteMany({ where: { id: { in: [annId, zedId] } } });
    await prisma.household.deleteMany({ where: { name: TAG } });
});

it('reaches the oldest live visit on page 3', async () => {
    const { rows, total } = await read({ q: TAG, page: '3' });
    expect(total).toBe(129);
    expect(rows).toHaveLength(29);
    expect(Date.parse(rows[28].arrivedAt)).toBe(FIRST + DAY);
});

it('keeps visits with one arrival time in one order across a page edge', async () => {
    // Ascending from day 70, 40 of Ann's visits come first, so Zed's 20 tied ones straddle the edge at 50.
    const rows = await readAll({ q: TAG, from: dayOf(70), sortDir: 'asc' });
    expect(rows).toHaveLength(60);
    expect(rows[49].arrivedAt).toBe(rows[50].arrivedAt);
    expect(new Set(rows.map((r) => r.id)).size).toBe(60);
    const ties = rows.slice(40).map((r) => r.id);
    expect(ties).toEqual([...ties].sort((a, b) => a - b));
});

it('sorts by name over every page, not within one', async () => {
    const rows = await readAll({ q: TAG, sortBy: 'participant', sortDir: 'desc' });
    expect(rows.slice(0, 20).every((r) => r.personId === zedId)).toBe(true);
    expect(rows.slice(20).every((r) => r.personId === annId)).toBe(true);
});

it('finds an old visit by name and day, and by its number', async () => {
    const { rows, total } = await read({ q: `ANN ${TAG}`, from: dayOf(5), to: dayOf(5) });
    expect(total).toBe(1);
    expect(Date.parse(rows[0].arrivedAt)).toBe(FIRST + 5 * DAY);
    expect((await readAll({ q: String(rows[0].id) })).map((r) => r.id)).toContain(rows[0].id);
});

it('lists an old removed visit only when asked, and names who removed it', async () => {
    expect((await read({ q: TAG, to: dayOf(0) })).total).toBe(0);
    const { rows, people, total } = await read({ q: TAG, removed: 'true', to: dayOf(0) });
    expect(total).toBe(1);
    expect(rows[0].deletedAt).toEqual(expect.any(String));
    expect(people).toEqual([{ id: zedId, name: `Zed ${TAG}` }]);
    expect((await read({ q: TAG, removed: 'true', sortBy: 'deletedAt' })).rows[0].id).toBe(rows[0].id);
});

it('answers a page past the end with no rows and the same total', async () => {
    expect(await read({ q: TAG, page: '9' })).toEqual({ rows: [], people: [], total: 129 });
});
