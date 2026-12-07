/**
 * @jest-environment node
 */
/**
 * The household machine on the engine, against an in-memory OrgMembership table
 * behind a fake client. The root client has no delegates of its own, so a write
 * that escaped the transaction would throw.
 */
import prisma from '@/lib/prisma';
import { personActor } from '@/lib/auditActor';
import { apply } from '@/lib/lifecycle/machine';
import type { Equal, Expect } from '@/lib/lifecycle';
import { HOUSEHOLD, TRANSITIONS, type HouseholdStatus } from '@/lib/membership/householdStatus';
import { applyHouseholdDenial } from '@/lib/membership/denial';

type Row = { id: number; status: HouseholdStatus; householdId: number };
type Where = { [key: string]: unknown; AND?: Where[] };

const mockTable: { rows: Row[]; audit: Record<string, unknown>[]; tx: unknown; beforeUpdate?: (row: Row) => void } = {
    rows: [],
    audit: [],
    tx: null,
};

jest.mock('@/lib/prisma', () => {
    const matches = (row: Row, where: Where): boolean =>
        Object.entries(where).every(([key, value]) =>
            key === 'AND' ? (where.AND ?? []).every((clause) => matches(row, clause)) : Object.entries(row).some(([k, v]) => k === key && v === value),
        );
    const tx = {
        orgMembership: {
            findUnique: async ({ where }: { where: { id: number } }) => {
                const row = mockTable.rows.find((r) => r.id === where.id);
                return row ? { ...row } : null;
            },
            updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
                const row = mockTable.rows.find((r) => r.id === where.id);
                if (row) mockTable.beforeUpdate?.(row);
                const hit = mockTable.rows.filter((r) => matches(r, where));
                for (const r of hit) Object.assign(r, data);
                return { count: hit.length };
            },
        },
        auditLog: {
            create: async ({ data }: { data: Record<string, unknown> }) => {
                mockTable.audit.push(data);
                return data;
            },
        },
        $transaction: <T>(fn: (inner: unknown) => Promise<T>) => fn(tx),
    };
    const root = {
        $transaction: <T>(fn: (inner: unknown) => Promise<T>) => {
            mockTable.tx = tx;
            return fn(tx);
        },
    };
    return { __esModule: true, default: root };
});

jest.mock('@/lib/membership/denial', () => ({
    applyHouseholdDenial: jest.fn().mockResolvedValue({ revokedReviewIds: [], boardItemIds: [] }),
}));
const applyDenial = jest.mocked(applyHouseholdDenial);

type HouseholdEvent = keyof typeof HOUSEHOLD.events;
export type _Events = Expect<Equal<HouseholdEvent, 'converge' | 'revoke' | 'deny' | 'restore'>>;

const actor = personActor(99);
const STATES: readonly HouseholdStatus[] = ['NONE', 'ACTIVE', 'REVOKED', 'DENIED'];

function seed(status: HouseholdStatus) {
    mockTable.rows = [{ id: 1, status, householdId: 7 }];
}

beforeEach(() => {
    mockTable.rows = [];
    mockTable.audit = [];
    mockTable.beforeUpdate = undefined;
    applyDenial.mockClear();
});

/** The household table as it was written out by hand before it was derived from the events. */
const LITERAL_TRANSITIONS = [
    { from: '∅', to: 'NONE', event: 'ensureHouseholdMembership', actor: 'applicant/board/system' },
    { from: 'NONE', to: 'ACTIVE', event: 'application converges (paid + check cleared)', actor: 'system' },
    { from: 'REVOKED', to: 'ACTIVE', event: 'application converges (paid + check cleared)', actor: 'system' },
    { from: 'ACTIVE', to: 'REVOKED', event: 'revoke', actor: 'board' },
    { from: 'NONE', to: 'DENIED', event: 'deny', actor: 'board' },
    { from: 'ACTIVE', to: 'DENIED', event: 'deny', actor: 'board' },
    { from: 'REVOKED', to: 'DENIED', event: 'deny', actor: 'board' },
    { from: 'DENIED', to: 'NONE', event: 'restore (undeny)', actor: 'board' },
];

/** Each hand-written event name and the event identifier that replaces it. */
const EVENT_FOR: Record<string, string> = {
    ensureHouseholdMembership: 'create',
    'application converges (paid + check cleared)': 'converge',
    revoke: 'revoke',
    deny: 'deny',
    'restore (undeny)': 'restore',
};

describe('the derived household table', () => {
    it('has the same edges, events and actors as the hand-written table', () => {
        expect(TRANSITIONS.map((t) => [t.from, t.to, t.event, t.actor])).toEqual(
            LITERAL_TRANSITIONS.map((t) => [t.from, t.to, EVENT_FOR[t.event], t.actor]),
        );
    });
});

/** What each event does from each state: a move, the same-state no-op, or a refusal. */
const OUTCOMES: Record<HouseholdEvent, Record<HouseholdStatus, 'moves' | 'no-op' | 'refused'>> = {
    converge: { NONE: 'moves', REVOKED: 'moves', ACTIVE: 'no-op', DENIED: 'refused' },
    revoke: { NONE: 'refused', REVOKED: 'refused', ACTIVE: 'moves', DENIED: 'refused' },
    deny: { NONE: 'moves', REVOKED: 'moves', ACTIVE: 'moves', DENIED: 'refused' },
    restore: { NONE: 'refused', REVOKED: 'refused', ACTIVE: 'refused', DENIED: 'moves' },
};

describe('household events', () => {
    const events: readonly HouseholdEvent[] = ['converge', 'revoke', 'deny', 'restore'];
    const cases = events.flatMap((event) => STATES.map((state) => ({ event, state })));

    it.each(cases)('$event from $state', async ({ event, state }) => {
        seed(state);
        const to = HOUSEHOLD.events[event].to;
        const result = await apply(prisma, HOUSEHOLD, 1, event, { actor, reason: 'test' });

        const outcome = OUTCOMES[event][state];
        if (outcome === 'refused') {
            expect(result).toEqual({ applied: false, at: state });
            expect(mockTable.rows[0].status).toBe(state);
            expect(mockTable.audit).toHaveLength(0);
        } else if (outcome === 'no-op') {
            expect(result).toEqual({ applied: true, moved: false, from: state, to });
            expect(mockTable.audit).toHaveLength(0);
        } else {
            expect(result).toEqual({ applied: true, moved: true, from: state, to });
            expect(mockTable.rows[0].status).toBe(to);
            expect(mockTable.audit).toHaveLength(1);
        }
    });

    it("an ACTIVE household's renewal converging is a success that writes nothing", async () => {
        seed('ACTIVE');
        const result = await apply(prisma, HOUSEHOLD, 1, 'converge', { actor, reason: 'renewal' });
        expect(result).toEqual({ applied: true, moved: false, from: 'ACTIVE', to: 'ACTIVE' });
        expect(mockTable.audit).toHaveLength(0);
        expect(applyDenial).not.toHaveBeenCalled();
    });

    it('refuses when a concurrent write wins the compare-and-set, and writes no audit row', async () => {
        seed('ACTIVE');
        mockTable.beforeUpdate = (row) => {
            row.status = 'DENIED';
        };
        const result = await apply(prisma, HOUSEHOLD, 1, 'revoke', { actor, reason: 'test' });
        expect(result).toEqual({ applied: false, at: 'DENIED' });
        expect(mockTable.audit).toHaveLength(0);
    });

    it('writes the audit row with the old and new status and the reason, under the household', async () => {
        seed('ACTIVE');
        await apply(prisma, HOUSEHOLD, 1, 'revoke', { actor, reason: 'payment lapsed' });
        expect(mockTable.audit).toEqual([
            {
                ...actor,
                action: 'EDIT',
                tableName: 'OrgMembership',
                affectedEntityId: 1,
                secondaryAffectedEntity: 7,
                oldData: { status: 'ACTIVE' },
                newData: { status: 'REVOKED', reason: 'payment lapsed' },
            },
        ]);
    });
});

describe('entering DENIED', () => {
    it.each<HouseholdStatus>(['NONE', 'ACTIVE', 'REVOKED'])('applies the denial inside the same transaction, from %s', async (from) => {
        seed(from);
        await apply(prisma, HOUSEHOLD, 1, 'deny', { actor, reason: 'test' });
        expect(applyDenial).toHaveBeenCalledTimes(1);
        expect(applyDenial).toHaveBeenCalledWith(mockTable.tx, 7, actor);
    });

    it.each<[HouseholdEvent, HouseholdStatus]>([
        ['revoke', 'ACTIVE'],
        ['converge', 'NONE'],
        ['restore', 'DENIED'],
    ])('applies no denial on %s from %s', async (event, from) => {
        seed(from);
        await apply(prisma, HOUSEHOLD, 1, event, { actor, reason: 'test' });
        expect(applyDenial).not.toHaveBeenCalled();
    });

    it('applies no denial when the compare-and-set misses', async () => {
        seed('ACTIVE');
        mockTable.beforeUpdate = (row) => {
            row.status = 'REVOKED';
        };
        expect(await apply(prisma, HOUSEHOLD, 1, 'deny', { actor, reason: 'test' })).toEqual({ applied: false, at: 'REVOKED' });
        expect(applyDenial).not.toHaveBeenCalled();
    });
});
