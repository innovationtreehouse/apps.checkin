/**
 * @jest-environment node
 */
/**
 * GET /api/shop/certifications through the real handler(): each view selects
 * only the cert, tool and person columns the certification pages read.
 * POST: the active-member-family checks on the certifier and the target, and
 * who may set a level below certifier versus the certifier level itself, and
 * the re-read of the caller's own level inside the write's transaction, and the
 * email to a person who becomes, or stops being, a certifier. The two warnings
 * that wait for an acknowledgement: naming a certifier whose background check isn't
 * current, and lowering the last certifier who can act on the tool. The refusal to
 * make anyone a certifier who is under 21 or whose age isn't known.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { isActiveOrgMember } from '@/lib/orgMembership';
import { enqueueCertifierChange } from '@/lib/changeNotices';
import { deliverOutbox } from '@/lib/emailOutbox';
import { emailAfterAssignment } from '@/lib/membership/positionCheck';
import { CHECK_ACKNOWLEDGEMENT_CODE } from '@/lib/membership/positionCheckCode';
import { LAST_CERTIFIER_CODE } from '@/lib/shop/lastCertifierCode';
import { GET, POST } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/orgMembership', () => ({ ...jest.requireActual('@/lib/orgMembership'), isActiveOrgMember: jest.fn() }));
jest.mock('@/lib/appSettings', () => ({ ...jest.requireActual('@/lib/appSettings'), orgToday: jest.fn().mockResolvedValue(new Date('2026-10-27T00:00:00Z')) }));
jest.mock('@/lib/membership/positionCheck', () => ({ ...jest.requireActual('@/lib/membership/positionCheck'), emailAfterAssignment: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/checkStanding', () => ({ ...jest.requireActual('@/lib/membership/checkStanding'), checkValidFor: jest.fn().mockResolvedValue(new Date('2025-01-01T00:00:00Z')) }));
jest.mock('@/lib/membership/selfGrantGuard', () => ({
    refuseSelfGrant: jest.fn().mockResolvedValue(false),
    SELF_GRANT_REFUSAL_MESSAGE: 'self grant refused',
}));
jest.mock('@/lib/changeNotices', () => ({ enqueueCertifierChange: jest.fn().mockResolvedValue(31) }));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/logger', () => ({ logBackendError: jest.fn() }));

const findMany = jest.fn();
const findUnique = jest.fn();
const personFindUnique = jest.fn();
const ADULT = new Date('1980-01-01T00:00:00Z');
const CURRENT_CHECK = { dateOfBirth: ADULT, lastBackgroundCheck: new Date('2026-01-01T00:00:00Z') };
const tx = {
    person: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn().mockResolvedValue({ householdJoinPending: false, _count: { accounts: 1 } }) },
    boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    orgMembershipProcess: { findMany: jest.fn().mockResolvedValue([]) },
    toolStatus: {
        count: jest.fn(),
        findUnique: jest.fn(),
        updateMany: jest.fn(),
        createMany: jest.fn(),
        findUniqueOrThrow: jest.fn(),
    },
    auditLog: { create: jest.fn().mockResolvedValue({ id: 55 }) },
    tool: { findUniqueOrThrow: jest.fn().mockResolvedValue({ name: 'Table Saw' }) },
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
const UNDER_AGE_REFUSAL = "A certifier must be at least 21, so this person can't be made one.";
const AGE_NEEDED_REFUSAL = 'This person needs a birth date on file before they can be made a certifier. A lead of their household can add it, or mark them over 25 if they are.';

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 5, isSysadmin: false, isBoardMember: true } });
    findMany.mockResolvedValue([]);
    tx.person.findUnique.mockResolvedValue(CURRENT_CHECK);
    tx.toolStatus.count.mockResolvedValue(1);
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

    it('refuses a certifier on another tool', async () => {
        const toolStatuses = [{ toolId: TOOL_ID + 1, level: 'MAY_CERTIFY_OTHERS' }];
        mockSession.mockResolvedValue({ user: { id: CERTIFIER_ID, isSysadmin: false, isBoardMember: false, toolStatuses } });
        findUnique.mockImplementation(async ({ where }) => toolStatuses.find((s) => s.toolId === where.personId_toolId.toolId) ?? null);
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

    it.each([
        ['a first level of certifier', null, 'MAY_CERTIFY_OTHERS', true],
        ['a level raised to certifier', 'CERTIFIED', 'MAY_CERTIFY_OTHERS', true],
        ['a certifier lowered', 'MAY_CERTIFY_OTHERS', 'BASIC', false],
    ])('emails the person for %s, keyed by its audit row', async (_label, from, to, isCertifier) => {
        signInAs({ isBoardMember: true });
        callerLevel(null);
        targetLevel(from);

        expect((await post(to)).status).toBe(200);

        expect(jest.mocked(enqueueCertifierChange).mock.calls).toEqual([[tx, 'Table Saw', TARGET_ID, isCertifier, 55]]);
        expect(deliverOutbox).toHaveBeenCalledWith([31]);
    });

    it('emails a certifier lowered while their household is not an active member', async () => {
        signInAs({ isBoardMember: true });
        callerLevel(null);
        targetLevel('MAY_CERTIFY_OTHERS');
        mockIsActiveOrgMember.mockResolvedValue(false);

        expect((await post('BASIC')).status).toBe(200);

        expect(enqueueCertifierChange).toHaveBeenCalledWith(tx, 'Table Saw', TARGET_ID, false, 55);
    });

    it.each([
        ['certifier saved over certifier', 'MAY_CERTIFY_OTHERS', 'MAY_CERTIFY_OTHERS'],
        ['a first level below certifier', null, 'BASIC'],
        ['a move between levels below certifier', 'BASIC', 'INSTRUCTOR'],
    ])('emails nobody for %s', async (_label, from, to) => {
        signInAs({ isBoardMember: true });
        callerLevel('MAY_CERTIFY_OTHERS');
        targetLevel(from);

        expect((await post(to)).status).toBe(200);

        expect(enqueueCertifierChange).not.toHaveBeenCalled();
        expect(deliverOutbox).toHaveBeenCalledWith([]);
    });

    it.each([
        ['the level', () => tx.toolStatus.updateMany.mockRejectedValueOnce(new Error('write failed'))],
        ['its audit row', () => tx.auditLog.create.mockRejectedValueOnce(new Error('write failed'))],
    ])('rolls the change back and answers 500 when %s cannot be written', async (_label, failWrite) => {
        signInAs({});
        callerLevel('MAY_CERTIFY_OTHERS');
        targetLevel('BASIC');
        failWrite();

        const res = await post('CERTIFIED');

        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ error: 'Failed to upsert certification' });
        // The transaction rejecting is what leaves the level as it was.
        await expect(transaction.mock.results[0].value).rejects.toThrow('write failed');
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

describe('POST warnings that wait for an acknowledgement', () => {
    const post = (level: string, acks: Record<string, unknown> = {}) => POST(new Request('http://localhost/api/shop/certifications', {
        method: 'POST',
        body: JSON.stringify({ personId: TARGET_ID, toolId: TOOL_ID, level, ...acks }),
    }));
    const targetHolds = (level: string | null) => {
        tx.toolStatus.findUnique.mockResolvedValue(level ? { personId: TARGET_ID, toolId: TOOL_ID, level } : null);
    };
    const ackRows = () => tx.auditLog.create.mock.calls.filter(([{ data }]) => data.tableName === 'BG_CHECK_ACKNOWLEDGED');
    // The transaction rejecting is what rolls the write back.
    const expectWarned = async (res: Response, code: string) => {
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code });
        await expect(transaction.mock.results[0].value).rejects.toMatchObject({ code });
        expect(ackRows()).toHaveLength(0);
        expect(enqueueCertifierChange).not.toHaveBeenCalled();
        expect(emailAfterAssignment).not.toHaveBeenCalled();
        expect(deliverOutbox).not.toHaveBeenCalled();
    };

    beforeEach(() => {
        personFindUnique.mockResolvedValue({ householdId: 3 });
        findUnique.mockResolvedValue({ level: 'MAY_CERTIFY_OTHERS' });
        mockIsActiveOrgMember.mockResolvedValue(true);
        tx.$queryRaw.mockResolvedValue([{ level: 'MAY_CERTIFY_OTHERS' }]);
        tx.toolStatus.createMany.mockResolvedValue({ count: 1 });
        tx.toolStatus.updateMany.mockResolvedValue({ count: 1 });
        tx.toolStatus.findUniqueOrThrow.mockResolvedValue({ personId: TARGET_ID, toolId: TOOL_ID });
        transaction.mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
    });

    describe('naming a certifier', () => {
        const LAPSED = { dateOfBirth: ADULT, lastBackgroundCheck: new Date('2020-01-01T00:00:00Z') };

        it.each([
            ['a lapsed check', LAPSED],
            ['no check', { dateOfBirth: ADULT, lastBackgroundCheck: null }],
            ['an over-25 declaration and no check', { dateOfBirth: null, isDeclaredAdult: true, lastBackgroundCheck: null }],
        ])('warns for %s, then saves, audits and emails once acknowledged', async (_label, target) => {
            targetHolds('CERTIFIED');
            tx.person.findUnique.mockResolvedValue(target);

            await expectWarned(await post('MAY_CERTIFY_OTHERS'), CHECK_ACKNOWLEDGEMENT_CODE);

            expect((await post('MAY_CERTIFY_OTHERS', { acknowledgeCheck: true })).status).toBe(200);
            expect(ackRows()).toEqual([[expect.objectContaining({
                data: expect.objectContaining({ actorId: CERTIFIER_ID, affectedEntityId: TARGET_ID, newData: { position: 'TOOL_CERTIFIER' } }),
            })]]);
            expect(emailAfterAssignment).toHaveBeenCalledWith([55], CERTIFIER_ID);
            expect(enqueueCertifierChange).toHaveBeenCalledWith(tx, 'Table Saw', TARGET_ID, true, 55);
        });

        it.each([
            ['a current check', CURRENT_CHECK],
            ['a current check, 21 today', { ...CURRENT_CHECK, dateOfBirth: new Date('2005-10-27T00:00:00Z') }],
            ['a current check, declared over 25', { ...CURRENT_CHECK, dateOfBirth: null, isDeclaredAdult: true }],
        ])('saves with no warning for %s', async (_label, target) => {
            targetHolds(null);
            tx.person.findUnique.mockResolvedValue(target);

            expect((await post('MAY_CERTIFY_OTHERS')).status).toBe(200);
            expect(ackRows()).toHaveLength(0);
            expect(emailAfterAssignment).toHaveBeenCalledWith([], CERTIFIER_ID);
        });

        it.each([
            ['a first level, for someone 21 tomorrow', null, { dateOfBirth: new Date('2005-10-28T00:00:00Z') }, UNDER_AGE_REFUSAL],
            ['a raise, for a child', 'INSTRUCTOR', { dateOfBirth: new Date('2014-01-01T00:00:00Z') }, UNDER_AGE_REFUSAL],
            ['someone aged 20 who is also declared over 25', null, { dateOfBirth: new Date('2006-01-01T00:00:00Z'), isDeclaredAdult: true }, UNDER_AGE_REFUSAL],
            ['someone with no age on file', null, { dateOfBirth: null, isDeclaredAdult: false }, AGE_NEEDED_REFUSAL],
            ['a recorded child whose birth date is to come', null, { dateOfBirth: null, isDeclaredAdult: false, ageToCome: 'CHILD' }, AGE_NEEDED_REFUSAL],
            ['a recorded adult whose birth date is to come', null, { dateOfBirth: null, isDeclaredAdult: false, ageToCome: 'ADULT' }, AGE_NEEDED_REFUSAL],
        ])('refuses %s, whatever is acknowledged', async (_label, from, age, refusal) => {
            targetHolds(from);
            tx.person.findUnique.mockResolvedValue({ ...age, lastBackgroundCheck: null });

            const res = await post('MAY_CERTIFY_OTHERS', { acknowledgeCheck: true, acknowledgeLastCertifier: true });

            expect(res.status).toBe(409);
            expect(await res.json()).toEqual({ error: refusal });
            // The transaction rejecting is what rolls the write back.
            await expect(transaction.mock.results[0].value).rejects.toThrow(refusal);
            expect(ackRows()).toHaveLength(0);
            expect(enqueueCertifierChange).not.toHaveBeenCalled();
            expect(deliverOutbox).not.toHaveBeenCalled();
        });

        it.each([
            ['a first level below certifier', null, 'BASIC'],
            ['a raise below certifier', 'BASIC', 'INSTRUCTOR'],
            ['a certifier lowered', 'MAY_CERTIFY_OTHERS', 'CERTIFIED'],
            ['certifier saved over certifier', 'MAY_CERTIFY_OTHERS', 'MAY_CERTIFY_OTHERS'],
        ])('allows %s for someone under 21 or of unknown age', async (_label, from, to) => {
            targetHolds(from);
            for (const dateOfBirth of [new Date('2006-10-27T00:00:00Z'), null]) {
                tx.person.findUnique.mockResolvedValue({ ...CURRENT_CHECK, dateOfBirth });
                expect((await post(to)).status).toBe(200);
            }
        });

        it.each([
            ['certifier saved over certifier', 'MAY_CERTIFY_OTHERS', 'MAY_CERTIFY_OTHERS'],
            ['a first level below certifier', null, 'BASIC'],
            ['a raise below certifier', 'BASIC', 'INSTRUCTOR'],
            ['a certifier lowered', 'MAY_CERTIFY_OTHERS', 'CERTIFIED'],
        ])('never asks about the check for %s', async (_label, from, to) => {
            targetHolds(from);
            tx.person.findUnique.mockResolvedValue(LAPSED);

            expect((await post(to)).status).toBe(200);
            expect(ackRows()).toHaveLength(0);
        });
    });

    describe('lowering a certifier', () => {
        it('warns when nobody left can act as a certifier, then saves once acknowledged', async () => {
            targetHolds('MAY_CERTIFY_OTHERS');
            tx.toolStatus.count.mockResolvedValue(0);

            await expectWarned(await post('CERTIFIED'), LAST_CERTIFIER_CODE);

            expect((await post('CERTIFIED', { acknowledgeLastCertifier: true })).status).toBe(200);
            expect(enqueueCertifierChange).toHaveBeenCalledWith(tx, 'Table Saw', TARGET_ID, false, 55);
        });

        it('is not let through by the background-check acknowledgement', async () => {
            targetHolds('MAY_CERTIFY_OTHERS');
            tx.toolStatus.count.mockResolvedValue(0);

            await expectWarned(await post('CERTIFIED', { acknowledgeCheck: true }), LAST_CERTIFIER_CODE);
        });

        it('locks the tool after the write and before counting who is left', async () => {
            targetHolds('MAY_CERTIFY_OTHERS');

            expect((await post('CERTIFIED')).status).toBe(200);
            const [write] = tx.toolStatus.updateMany.mock.invocationCallOrder;
            const [lock] = tx.$queryRaw.mock.invocationCallOrder;
            const [count] = tx.toolStatus.count.mock.invocationCallOrder;
            expect(tx.$queryRaw.mock.calls[0][0].join('?')).toContain('FROM "Tool" WHERE id = ? FOR NO KEY UPDATE');
            expect([write, lock, count]).toEqual([write, lock, count].sort((a, b) => a - b));
        });

        it.each([
            ['a change below certifier', 'INSTRUCTOR', 'BASIC'],
            ['certifier saved over certifier', 'MAY_CERTIFY_OTHERS', 'MAY_CERTIFY_OTHERS'],
            ['naming a certifier', 'CERTIFIED', 'MAY_CERTIFY_OTHERS'],
        ])('never counts certifiers for %s', async (_label, from, to) => {
            targetHolds(from);
            tx.toolStatus.count.mockResolvedValue(0);

            expect((await post(to)).status).toBe(200);
            expect(tx.toolStatus.count).not.toHaveBeenCalled();
        });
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
