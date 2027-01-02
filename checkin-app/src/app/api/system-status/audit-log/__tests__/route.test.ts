/**
 * @jest-environment node
 */
/**
 * Guard: the three filter-dropdown reads must dedup in SQL, not in the client.
 * Prisma's `distinct` is a client-side filter — it emits a bare SELECT with no
 * DISTINCT and no LIMIT, so every AuditLog row the org has ever written crosses
 * the wire on every load of this page. `groupBy` emits SQL GROUP BY (verified
 * against Postgres 15; numbers in the PR body). This pins the call shape, which
 * is the only thing observable without a live database.
 *
 * withAuth is mocked to a passthrough — the auth gate is not what's under test.
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown) => unknown) =>
        (req: Request, auth: unknown) => handler(req, auth),
}));
jest.mock('@/lib/appSettings', () => ({
    ...jest.requireActual('@/lib/appSettings'),
    resolveDisplayTimezone: jest.fn().mockResolvedValue('America/Chicago'),
}));

import { GET } from '../route';
import prisma from '@/lib/prisma';

const groupBy = () => prisma.auditLog.groupBy as unknown as jest.Mock;
const findMany = () => prisma.auditLog.findMany as unknown as jest.Mock;

beforeEach(() => {
    prisma.auditLog.count = jest.fn().mockResolvedValue(0);
    prisma.auditLog.findMany = jest.fn().mockResolvedValue([]);
    prisma.auditLog.groupBy = jest.fn().mockImplementation(({ by }: { by: string[] }) => {
        if (by[0] === 'tableName') return Promise.resolve([{ tableName: 'Visit' }]);
        if (by[0] === 'actorId') return Promise.resolve([{ actorId: 7 }]);
        if (by[0] === 'actorSystem') return Promise.resolve([{ actorSystem: 'cron:nightly' }]);
        throw new Error(`unexpected groupBy column: ${by.join(',')}`);
    });
    prisma.person.findMany = jest.fn().mockResolvedValue([{ id: 7, name: 'Ada' }]);
});

const call = (query = '') =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (GET as any)(new Request(`http://localhost/api/system-status/audit-log${query}`), {
        type: 'session',
        user: { isSysadmin: true, isBoardMember: false },
    });

describe('GET /api/system-status/audit-log — dropdown reads dedup in SQL', () => {
    it('reads each dropdown column with groupBy', async () => {
        await call();
        const columns = groupBy().mock.calls.map((c) => c[0].by).flat().sort();
        expect(columns).toEqual(['actorId', 'actorSystem', 'tableName']);
    });

    it('never asks Prisma to dedup client-side', async () => {
        await call();
        for (const [args] of findMany().mock.calls) {
            expect(args).not.toHaveProperty('distinct');
        }
    });

    it('still serves the dropdown values it grouped', async () => {
        const body = await (await call()).json();
        expect(body.tables).toEqual(['Visit']);
        expect(body.actors).toEqual([{ id: 7, name: 'Ada' }]);
        expect(body.systemActors).toEqual(['cron:nightly']);
    });
});

describe('GET /api/system-status/audit-log — day filters', () => {
    it.each(['?from=x', '?to=2026-13-45', '?from=2026-1-2'])('answers 400 for a malformed day (%s), reading nothing', async (query) => {
        const res = await call(query);
        expect(res.status).toBe(400);
        expect(findMany()).not.toHaveBeenCalled();
    });

    it.each(['?from=2026-02-31', '?to=2026-02-29'])('answers 400 for a day the calendar lacks (%s), reading nothing', async (query) => {
        const res = await call(query);
        expect(res.status).toBe(400);
        expect(findMany()).not.toHaveBeenCalled();
    });

    it.each([
        ['an ordinary day', '2026-12-22', '2026-12-22T06:00:00.000Z', '2026-12-23T06:00:00.000Z'],
        ['the day clocks go back', '2026-11-01', '2026-11-01T05:00:00.000Z', '2026-11-02T06:00:00.000Z'],
    ])("filters %s by the organization's midnights", async (_label, day, gte, lt) => {
        await call(`?from=${day}&to=${day}`);
        const { where } = findMany().mock.calls[0][0];
        expect(where.timestamp).toEqual({ gte: new Date(gte), lt: new Date(lt) });
    });
});

describe("GET /api/system-status/audit-log — the viewer's own household", () => {
    const asBoard = () =>
        (GET as unknown as (req: Request, auth: unknown) => Promise<Response>)(
            new Request('http://localhost/api/system-status/audit-log?entityId=31'), { type: 'session', user: { id: 5, isBoardMember: true } },
        );

    it('leaves out the rows of its applications and check reviews, whatever else is filtered', async () => {
        prisma.person.findUnique = jest.fn().mockResolvedValue({ householdId: 7 });
        prisma.orgMembershipProcess.findMany = jest.fn().mockResolvedValue([{ id: 31, kind: 'PERSON_BG' }, { id: 32, kind: 'INITIAL' }]);
        findMany().mockResolvedValueOnce([{ id: 900 }]);
        expect((await asBoard()).status).toBe(200);
        expect(findMany().mock.calls[0][0].where).toEqual({
            tableName: 'OrgMembership', secondaryAffectedEntity: { in: [31, 32] }, newData: { path: ['via'], equals: 'background-check review' },
        });
        expect(findMany().mock.calls[1][0].where).toEqual({
            AND: [
                { OR: [{ tableName: { not: 'OrgMembershipProcess' } }, { affectedEntityId: { notIn: [31, 32] } }] },
                { OR: [{ tableName: { not: 'BackgroundCheckAttestation' } }, { secondaryAffectedEntity: null }, { secondaryAffectedEntity: { notIn: [31, 32] } }] },
                { id: { notIn: [900] } },
            ],
            OR: [{ affectedEntityId: 31 }, { secondaryAffectedEntity: 31 }],
        });
    });
});
