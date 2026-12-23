/**
 * @jest-environment node
 */
import { PATCH } from '../route';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: jest.fn() } }));
jest.mock('@/lib/appSettings', () => ({ ...jest.requireActual('@/lib/appSettings'), orgToday: jest.fn().mockResolvedValue(new Date('2026-12-19')) }));
jest.mock('@/lib/changeNotices', () => ({ enqueueRoleChanges: jest.fn().mockResolvedValue([]) }));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn() }));
jest.mock('@/lib/getFullAttendance', () => ({ invalidateAttendanceCache: jest.fn() }));

const patch = (body?: string) =>
    PATCH(new Request('http://localhost:4000/api/roles', { method: 'PATCH', ...(body === undefined ? {} : { body }) }) as unknown as import('next/server').NextRequest);

describe('PATCH /api/roles body validation', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7, isBoardMember: true } });
    });

    it.each([
        ['no body', undefined],
        ['an empty string', ''],
        ['malformed JSON', '{'],
        ['JSON null', 'null'],
        ['a JSON array', '[]'],
        ['an empty object', '{}'],
        ['a string targetUserId', JSON.stringify({ targetUserId: 'abc', isKeyholder: true })],
        ['a fractional targetUserId', JSON.stringify({ targetUserId: 1.5, isKeyholder: true })],
    ])('answers %s with 400 and writes nothing', async (_label, body) => {
        const res = await patch(body);
        expect(res.status).toBe(400);
        expect(typeof (await res.json()).error).toBe('string');
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});

describe('PATCH /api/roles through the real role rules', () => {
    const BOARD_ID = 7;
    const TARGET_ID = 20;

    /** A transaction over one target holding `held`, who is the only holder of each role. */
    function targetHolding(held: Set<string>, person: Record<string, unknown> = {}) {
        const people = [{ id: BOARD_ID, householdId: 1 }, { id: TARGET_ID, householdId: 2, email: 'p@example.com', name: 'Pat', canAccessStaging: false, ...person }];
        const tx = {
            $queryRaw: jest.fn().mockResolvedValue([{ archivedAt: null }]),
            person: {
                findUnique: jest.fn(async ({ where }: { where: { id: number } }) => people.find((p) => p.id === where.id) ?? null),
                findUniqueOrThrow: jest.fn().mockResolvedValue({ householdJoinPending: false, _count: { accounts: 1 } }),
                findMany: jest.fn().mockResolvedValue([{ id: TARGET_ID, householdId: 2 }]),
                update: jest.fn(),
            },
            personRole: {
                findMany: jest.fn(async () => [...held].map((role) => ({ role }))),
                count: jest.fn(async ({ where }: { where: { role: string } }) => (held.has(where.role) ? 1 : 0)),
                upsert: jest.fn(async ({ create }: { create: { role: string } }) => { held.add(create.role); }),
                deleteMany: jest.fn(async ({ where }: { where: { role: string } }) => { held.delete(where.role); }),
            },
            auditLog: { create: jest.fn().mockResolvedValue({ id: 55 }) },
        };
        (prisma.$transaction as jest.Mock).mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    }

    beforeEach(() => {
        jest.clearAllMocks();
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: BOARD_ID, isBoardMember: true } });
    });

    it('lets the Board remove Sysadmin from the only sysadmin', async () => {
        const held = new Set(['SYSADMIN']);
        targetHolding(held);

        const res = await patch(JSON.stringify({ targetUserId: TARGET_ID, isSysadmin: false }));

        expect(res.status).toBe(200);
        expect(held).toEqual(new Set());
    });

    it.each([
        ['isSysadmin', 'SYSADMIN'],
        ['isKeyholder', 'KEYHOLDER'],
        ['isOperations', 'OPERATIONS'],
        ['isInventoryManager', 'INVENTORY_MANAGER'],
    ])('grants %s to someone under 18', async (flag, role) => {
        const held = new Set<string>();
        targetHolding(held, { dateOfBirth: new Date('2012-01-01'), isDeclaredAdult: false, ageToCome: null });

        const res = await patch(JSON.stringify({ targetUserId: TARGET_ID, [flag]: true }));

        expect(res.status).toBe(200);
        expect(held).toEqual(new Set([role]));
    });
});
