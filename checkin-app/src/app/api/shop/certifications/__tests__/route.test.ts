/**
 * @jest-environment node
 */
/**
 * GET /api/shop/certifications through the real handler(): each view selects
 * only the cert, tool and person columns the certification pages read.
 * POST: the active-member-family checks on the certifier and the target, and
 * who may set a level below certifier versus the certifier level itself, and
 * the re-read of the caller's own level inside the write's transaction.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { isActiveOrgMember } from '@/lib/orgMembership';
import { GET, POST } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/orgMembership', () => ({ isActiveOrgMember: jest.fn() }));
jest.mock('@/lib/membership/selfGrantGuard', () => ({
    refuseSelfGrant: jest.fn().mockResolvedValue(false),
    SELF_GRANT_REFUSAL_MESSAGE: 'self grant refused',
}));
jest.mock('@/lib/getKioskCertifications', () => ({ invalidateKioskCertificationsCache: jest.fn() }));
jest.mock('@/lib/logger', () => ({ logBackendError: jest.fn() }));

const findMany = jest.fn();
const findUnique = jest.fn();
const personFindUnique = jest.fn();
const tx = {
    toolStatus: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
        createMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
    },
    auditLog: { create: jest.fn() },
    $queryRaw: jest.fn(),
};
const transaction = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        toolStatus: {
            findMany: (...a: unknown[]) => findMany(...a),
            findUnique: (...a: unknown[]) => findUnique(...a),
        },
        person: { findUnique: (...a: unknown[]) => personFindUnique(...a) },
        $transaction: (...a: unknown[]) => transaction(...a),
    },
}));

const mockSession = jest.mocked(getServerSession);
const mockIsActiveOrgMember = jest.mocked(isActiveOrgMember);
const req = (query: string) => new Request(`http://localhost/api/shop/certifications${query}`) as unknown as NextRequest;
const CERT_KEYS = ['level', 'person', 'personId', 'tool', 'toolId'];
const TOOL_SELECT = { select: { id: true, name: true } };
const PERSON_SELECT = { select: { id: true, name: true } };

const CERTIFIER_ID = 5;
const TARGET_ID = 9;
const TOOL_ID = 7;
const CERTIFIER_REFUSAL = 'Forbidden: certifier must belong to an active Treehouse Member household';
const TARGET_REFUSAL = 'Forbidden: target must belong to an active Treehouse Member household';

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 5, isSysadmin: false, isBoardMember: true } });
    findMany.mockResolvedValue([]);
});

it.each([
    ['all assignments', '?all=true', PERSON_SELECT],
    ['one tool', '?toolId=7', PERSON_SELECT],
    ['one person', '?personId=9', false],
])('selects only the read columns for %s', async (_label, query, person) => {
    expect((await GET(req(query))).status).toBe(200);

    const args = findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty('include');
    expect(Object.keys(args.select).sort()).toEqual(CERT_KEYS);
    expect(args.select.tool).toEqual(TOOL_SELECT);
    expect(args.select.person).toEqual(person);
});

describe('POST active-member-family checks', () => {
    const post = () => POST(new Request('http://localhost/api/shop/certifications', {
        method: 'POST',
        body: JSON.stringify({ personId: TARGET_ID, toolId: TOOL_ID, level: 'CERTIFIED' }),
    }));
    const signInAs = (roles: { isSysadmin?: boolean; isBoardMember?: boolean }) =>
        mockSession.mockResolvedValue({ user: { id: CERTIFIER_ID, isSysadmin: false, isBoardMember: false, ...roles } });
    const activeMembers = (...ids: number[]) =>
        mockIsActiveOrgMember.mockImplementation(async (id: number) => ids.includes(id));
    const expectNoToolStatusWrite = () => {
        expect(transaction).not.toHaveBeenCalled();
        expect(tx.toolStatus.updateMany).not.toHaveBeenCalled();
        expect(tx.toolStatus.createMany).not.toHaveBeenCalled();
    };

    beforeEach(() => {
        personFindUnique.mockResolvedValue({ householdId: 3 });
        findUnique.mockResolvedValue({ personId: CERTIFIER_ID, toolId: TOOL_ID, level: 'MAY_CERTIFY_OTHERS' });
        tx.$queryRaw.mockResolvedValue([{ level: 'MAY_CERTIFY_OTHERS' }]);
        tx.toolStatus.findUnique.mockResolvedValue(null);
        tx.toolStatus.createMany.mockResolvedValue({ count: 1 });
        tx.toolStatus.findUniqueOrThrow.mockResolvedValue({ personId: TARGET_ID, toolId: TOOL_ID, level: 'CERTIFIED' });
        transaction.mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
    });

    it('refuses a tool certifier outside an active member family', async () => {
        signInAs({});
        activeMembers(TARGET_ID);

        const res = await post();

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: CERTIFIER_REFUSAL });
        expect(mockIsActiveOrgMember).toHaveBeenCalledWith(CERTIFIER_ID);
        expectNoToolStatusWrite();
    });

    it.each([
        ['sysadmin', { isSysadmin: true }],
        ['Board member', { isBoardMember: true }],
    ])('lets a %s outside an active member family certify a member', async (_label, roles) => {
        signInAs(roles);
        activeMembers(TARGET_ID);

        const res = await post();

        expect(res.status).toBe(200);
        expect(mockIsActiveOrgMember).not.toHaveBeenCalledWith(CERTIFIER_ID);
        expect(tx.toolStatus.createMany).toHaveBeenCalledWith({
            data: { personId: TARGET_ID, toolId: TOOL_ID, level: 'CERTIFIED' },
            skipDuplicates: true,
        });
    });

    it.each([
        ['sysadmin', { isSysadmin: true }],
        ['Board member', { isBoardMember: true }],
        ['tool certifier', {}],
    ])('refuses a target outside an active member family for a %s', async (_label, roles) => {
        signInAs(roles);
        activeMembers(CERTIFIER_ID);

        const res = await post();

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: TARGET_REFUSAL });
        expect(mockIsActiveOrgMember).toHaveBeenCalledWith(TARGET_ID);
        expect(tx.toolStatus.updateMany).not.toHaveBeenCalled();
        expect(tx.toolStatus.createMany).not.toHaveBeenCalled();
    });

    describe('a target whose household is not an active member', () => {
        const postLevel = (level: string) => POST(new Request('http://localhost/api/shop/certifications', {
            method: 'POST',
            body: JSON.stringify({ personId: TARGET_ID, toolId: TOOL_ID, level }),
        }));
        const targetHolds = (level: string) => {
            tx.toolStatus.findUnique.mockResolvedValue({ personId: TARGET_ID, toolId: TOOL_ID, level });
            tx.toolStatus.updateMany.mockResolvedValue({ count: 1 });
        };

        beforeEach(() => {
            signInAs({});
            activeMembers(CERTIFIER_ID);
        });

        it.each([
            ['CERTIFIED', 'BASIC'],
            ['DOF', 'CERTIFIED'],
            ['INSTRUCTOR', 'BASIC'],
        ])('lets a certifier lower them from %s to %s', async (from, to) => {
            targetHolds(from);

            const res = await postLevel(to);

            expect(res.status).toBe(200);
            expect(tx.toolStatus.updateMany).toHaveBeenCalledWith({
                where: { personId: TARGET_ID, toolId: TOOL_ID, level: from },
                data: { level: to },
            });
        });

        it.each([
            ['BASIC', 'CERTIFIED'],
            ['CERTIFIED', 'DOF'],
            ['CERTIFIED', 'CERTIFIED'],
        ])('refuses a certifier moving them from %s to %s', async (from, to) => {
            targetHolds(from);

            const res = await postLevel(to);

            expect(res.status).toBe(403);
            expect(await res.json()).toMatchObject({ error: TARGET_REFUSAL });
            expect(tx.toolStatus.updateMany).not.toHaveBeenCalled();
        });
    });
});

describe('POST who may set a level', () => {
    const NOT_A_CERTIFIER = 'Forbidden: You are not authorized to certify users on this tool';
    const post = (level: string) => POST(new Request('http://localhost/api/shop/certifications', {
        method: 'POST',
        body: JSON.stringify({ personId: TARGET_ID, toolId: TOOL_ID, level }),
    }));
    const signInAs = (roles: { isSysadmin?: boolean; isBoardMember?: boolean }) =>
        mockSession.mockResolvedValue({ user: { id: CERTIFIER_ID, isSysadmin: false, isBoardMember: false, ...roles } });
    const callerLevel = (level: string | null) => {
        findUnique.mockResolvedValue(level ? { level } : null);
        tx.$queryRaw.mockResolvedValue(level ? [{ level }] : []);
    };
    const targetLevel = (level: string | null) => {
        tx.toolStatus.findUnique.mockResolvedValue(level ? { personId: TARGET_ID, toolId: TOOL_ID, level } : null);
        tx.toolStatus.findUniqueOrThrow.mockResolvedValue({ personId: TARGET_ID, toolId: TOOL_ID, level: 'CERTIFIED' });
    };
    const expectNoWrite = () => {
        expect(tx.toolStatus.updateMany).not.toHaveBeenCalled();
        expect(tx.toolStatus.createMany).not.toHaveBeenCalled();
    };

    beforeEach(() => {
        personFindUnique.mockResolvedValue({ householdId: 3 });
        mockIsActiveOrgMember.mockResolvedValue(true);
        tx.toolStatus.createMany.mockResolvedValue({ count: 1 });
        tx.toolStatus.updateMany.mockResolvedValue({ count: 1 });
        transaction.mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
    });

    it.each([
        ['Board member', { isBoardMember: true }, null],
        ['Board member certified (not certifier) on the tool', { isBoardMember: true }, 'CERTIFIED'],
        ['sysadmin', { isSysadmin: true }, null],
    ])('refuses a %s with no certifier level setting a level below certifier', async (_label, roles, held) => {
        signInAs(roles);
        callerLevel(held);
        targetLevel('BASIC');

        const res = await post('CERTIFIED');

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: NOT_A_CERTIFIER });
        expectNoWrite();
    });

    it.each([
        ['tool certifier', {}],
        ['Board member who is a certifier on the tool', { isBoardMember: true }],
    ])('lets a %s set a level below certifier', async (_label, roles) => {
        signInAs(roles);
        callerLevel('MAY_CERTIFY_OTHERS');
        targetLevel('BASIC');

        const res = await post('CERTIFIED');

        expect(res.status).toBe(200);
        expect(tx.toolStatus.updateMany).toHaveBeenCalledWith({
            where: { personId: TARGET_ID, toolId: TOOL_ID, level: 'BASIC' },
            data: { level: 'CERTIFIED' },
        });
    });

    it.each([
        ['demoted', [{ level: 'CERTIFIED' }]],
        ['removed', []],
    ])('refuses a tool certifier whose own level was %s before the write took its lock', async (_label, lockedRow) => {
        signInAs({});
        callerLevel('MAY_CERTIFY_OTHERS');
        tx.$queryRaw.mockResolvedValue(lockedRow);
        targetLevel('BASIC');

        const res = await post('CERTIFIED');

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: NOT_A_CERTIFIER });
        expectNoWrite();
    });

    it('lets a Board member with no certifier level grant the certifier level', async () => {
        signInAs({ isBoardMember: true });
        callerLevel(null);
        targetLevel('CERTIFIED');

        const res = await post('MAY_CERTIFY_OTHERS');

        expect(res.status).toBe(200);
        expect(tx.toolStatus.updateMany).toHaveBeenCalledWith({
            where: { personId: TARGET_ID, toolId: TOOL_ID, level: 'CERTIFIED' },
            data: { level: 'MAY_CERTIFY_OTHERS' },
        });
    });

    it('lets a Board member with no certifier level change a certifier\'s level', async () => {
        signInAs({ isBoardMember: true });
        callerLevel(null);
        targetLevel('MAY_CERTIFY_OTHERS');

        const res = await post('CERTIFIED');

        expect(res.status).toBe(200);
        expect(tx.toolStatus.updateMany).toHaveBeenCalledWith({
            where: { personId: TARGET_ID, toolId: TOOL_ID, level: 'MAY_CERTIFY_OTHERS' },
            data: { level: 'CERTIFIED' },
        });
    });

    it('refuses a tool certifier granting the certifier level', async () => {
        signInAs({});
        callerLevel('MAY_CERTIFY_OTHERS');
        targetLevel('CERTIFIED');

        const res = await post('MAY_CERTIFY_OTHERS');

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'Forbidden: Only admins and board members can grant the Certifier level' });
        expect(transaction).not.toHaveBeenCalled();
    });
});

describe('POST a level that is not a tool level', () => {
    it.each(['NONE', 'REMOVED'])('refuses %s and writes nothing', async (level) => {
        const res = await POST(new Request('http://localhost/api/shop/certifications', {
            method: 'POST',
            body: JSON.stringify({ personId: TARGET_ID, toolId: TOOL_ID, level }),
        }));

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'Invalid certification level' });
        expect(findUnique).not.toHaveBeenCalled();
        expect(transaction).not.toHaveBeenCalled();
    });

    it('offers no DELETE, so a level is removed only by setting another', async () => {
        expect(Object.keys(await import('../route'))).not.toContain('DELETE');
    });
});
