/**
 * @jest-environment node
 */
/**
 * The two warnings POST /api/shop/certifications answers 409 with until acknowledged,
 * against a real database: naming a certifier whose background check isn't current, and
 * lowering the last certifier who can act on the tool. A warned save changes nothing.
 * Someone under 21, or whose age isn't known, can't be named at all, and nothing
 * acknowledged changes that.
 */
import { backendPid, waitersBehind } from '@checkin/pg-test-harness/lockGate';
import { PrismaPg } from '@prisma/adapter-pg';
import { POST } from '@/app/api/shop/certifications/route';
import { PrismaClient, type AgeToCome, type OrgMembershipStatus, type PersonRoleKind, type ToolLevel } from '@/generated/prisma/client';
import { sendEmail } from '@/lib/email';
import { REGISTRY } from '@/lib/email-templates/registry';
import { CHECK_ACKNOWLEDGEMENT_CODE } from '@/lib/membership/positionCheckCode';
import { LAST_CERTIFIER_CODE } from '@/lib/shop/lastCertifierCode';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { signedIn } from '@/test-helpers/signedIn';
import { toolNameFields } from '@/lib/shop/toolName';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { getServerSession } from 'next-auth/next';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ ...jest.requireActual('@/lib/email'), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'certifier-warnings';
const YEAR = 365 * 86_400_000;
const UNDER_AGE = "A certifier must be at least 21, so this person can't be made one.";
const AGE_NEEDED = 'This person needs a birth date on file before they can be made a certifier. A lead of their household can add it, or mark them over 25 if they are.';
const AGED_20 = new Date(Date.now() - 20.5 * YEAR);
// The held transaction and the write take both of the app pool's connections, so the gate polls on its own.
const observer = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
let restoreBoardSettings: () => Promise<void>;
let boardId: number;
let toolId: number;
let seq = 0;

type Fields = { level?: ToolLevel; status?: OrgMembershipStatus; role?: PersonRoleKind; lastBackgroundCheck?: Date | null; dateOfBirth?: Date | null; isDeclaredAdult?: boolean; ageToCome?: AgeToCome };

async function person({ level, status = 'ACTIVE', role, lastBackgroundCheck = new Date(), dateOfBirth = new Date('1985-04-01'), isDeclaredAdult, ageToCome }: Fields = {}) {
    seq += 1;
    return fixtureClient.person.create({
        data: {
            ...signedIn(),
            email: `p${seq}-${TAG}@example.com`, name: `Person ${seq}`, dateOfBirth, isDeclaredAdult, ageToCome, lastBackgroundCheck,
            isHouseholdLead: true, household: { create: { name: `${TAG} HH ${seq}`, orgMembership: { create: { memberSince: new Date('2026-01-01'), status } } } },
            ...(level && { toolStatuses: { create: { toolId, level } } }),
            ...(role && { roles: { create: { role } } }),
        },
    });
}

function post(personId: number, level: ToolLevel, acks: Record<string, boolean> = {}) {
    return POST(new Request('http://localhost:4000/api/shop/certifications', { method: 'POST', body: JSON.stringify({ personId, toolId, level, ...acks }) }));
}

const levelOf = async (personId: number) => (await prisma.toolStatus.findUnique({ where: { personId_toolId: { personId, toolId } } }))?.level;
const acks = (personId: number) => prisma.auditLog.findMany({ where: { tableName: 'BG_CHECK_ACKNOWLEDGED', affectedEntityId: personId } });
const checkEmails = () => jest.mocked(sendEmail).mock.calls.filter(([, subject]) => subject === REGISTRY['membership.positionNeedsCheck'].defaultSubject);

async function wipe() {
    const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
    const ids = people.map((p) => p.id);
    const householdIds = people.map((p) => p.householdId);
    await prisma.emailOutbox.deleteMany({ where: { recipient: { contains: TAG } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { affectedEntityId: { in: ids }, tableName: 'BG_CHECK_ACKNOWLEDGED' }] } });
    await prisma.toolStatus.deleteMany({ where: { tool: { name: { contains: TAG } } } });
    await prisma.tool.deleteMany({ where: { name: { contains: TAG } } });
    await prisma.personRole.deleteMany({ where: { personId: { in: ids } } });
    await prisma.person.deleteMany({ where: { id: { in: ids } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
    await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    const data = { bgRecheckMonths: 27, orgMembershipYearBoundary: new Date('2000-09-01T00:00:00Z') };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await wipe();
    boardId = (await person()).id;
});

afterAll(async () => {
    await observer.$disconnect();
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

beforeEach(async () => {
    jest.mocked(sendEmail).mockClear();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true, isSysadmin: false } });
    toolId = (await prisma.tool.create({ data: toolNameFields(`${TAG} tool ${++seq}`) })).id;
});

describe('naming a certifier', () => {
    it.each([
        ['no check', { lastBackgroundCheck: null }],
        ['a check that has lapsed', { lastBackgroundCheck: new Date(Date.now() - 5 * YEAR) }],
        ['no check, declared over 25', { lastBackgroundCheck: null, dateOfBirth: null, isDeclaredAdult: true }],
    ])('waits for the acknowledgement for someone with %s, then saves, audits and emails', async (_label, fields) => {
        const target = await person({ level: 'CERTIFIED', ...fields });

        const first = await post(target.id, 'MAY_CERTIFY_OTHERS');
        expect(first.status).toBe(409);
        expect((await first.json()).code).toBe(CHECK_ACKNOWLEDGEMENT_CODE);
        expect(await levelOf(target.id)).toBe('CERTIFIED');
        expect(await acks(target.id)).toHaveLength(0);
        expect(sendEmail).not.toHaveBeenCalled();

        expect((await post(target.id, 'MAY_CERTIFY_OTHERS', { acknowledgeCheck: true })).status).toBe(200);
        expect(await levelOf(target.id)).toBe('MAY_CERTIFY_OTHERS');
        expect(await acks(target.id)).toEqual([expect.objectContaining({ actorId: boardId, newData: { position: 'TOOL_CERTIFIER' } })]);
        expect(checkEmails()).toHaveLength(1);
        expect(checkEmails()[0][0]).toBe(target.email);
        expect(checkEmails()[0][2]).toContain('Tool Certifier');
    });

    it.each([
        ['a current check', {}],
        ['a current check, aged 21', { dateOfBirth: new Date(Date.now() - 21.5 * YEAR) }],
        ['a current check, declared over 25', { dateOfBirth: null, isDeclaredAdult: true }],
    ])('saves at once for someone with %s', async (_label, fields) => {
        const target = await person(fields);
        expect((await post(target.id, 'MAY_CERTIFY_OTHERS')).status).toBe(200);
        expect(await levelOf(target.id)).toBe('MAY_CERTIFY_OTHERS');
        expect(await acks(target.id)).toHaveLength(0);
        expect(checkEmails()).toHaveLength(0);
    });

    it.each<[string, Fields, boolean, string]>([
        ['aged 20, by the Board', { dateOfBirth: AGED_20 }, true, UNDER_AGE],
        ['aged 20, by a sysadmin', { dateOfBirth: AGED_20 }, false, UNDER_AGE],
        ['aged 12 with no check, by the Board', { dateOfBirth: new Date(Date.now() - 12.5 * YEAR), lastBackgroundCheck: null }, true, UNDER_AGE],
        ['aged 20 and also declared over 25, by the Board', { dateOfBirth: AGED_20, isDeclaredAdult: true }, true, UNDER_AGE],
        ['with no age on file, by the Board', { dateOfBirth: null }, true, AGE_NEEDED],
        ['with no age on file, by a sysadmin', { dateOfBirth: null }, false, AGE_NEEDED],
        ['recorded as a child with the birth date to come, by the Board', { dateOfBirth: null, ageToCome: 'CHILD' }, true, AGE_NEEDED],
    ])('refuses someone %s, whatever is acknowledged, and changes nothing', async (_label, fields, isBoardMember, refusal) => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember, isSysadmin: !isBoardMember } });
        const target = await person({ level: 'INSTRUCTOR', ...fields });

        const res = await post(target.id, 'MAY_CERTIFY_OTHERS', { acknowledgeCheck: true, acknowledgeLastCertifier: true });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: refusal });
        expect(await levelOf(target.id)).toBe('INSTRUCTOR');
        expect(await prisma.auditLog.count({ where: { tableName: 'ToolStatus', affectedEntityId: target.id } })).toBe(0);
        expect(await acks(target.id)).toHaveLength(0);
        expect(sendEmail).not.toHaveBeenCalled();
    });

    it('leaves the levels below certifier open to someone aged 20', async () => {
        const certifier = await person({ level: 'MAY_CERTIFY_OTHERS' });
        const target = await person({ dateOfBirth: AGED_20 });
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: certifier.id, isBoardMember: false, isSysadmin: false } });
        expect((await post(target.id, 'INSTRUCTOR')).status).toBe(200);
        expect(await levelOf(target.id)).toBe('INSTRUCTOR');
    });
});

describe('lowering a certifier', () => {
    it('lowers one aged 20', async () => {
        const target = await person({ level: 'MAY_CERTIFY_OTHERS', dateOfBirth: AGED_20 });
        await person({ level: 'MAY_CERTIFY_OTHERS' });
        expect((await post(target.id, 'BASIC')).status).toBe(200);
        expect(await levelOf(target.id)).toBe('BASIC');
    });

    it.each<[string, Fields | null]>([
        ['nobody else holds a level', null],
        ['the only other holder is an instructor', { level: 'INSTRUCTOR' }],
        ["the only other certifier's household is a former member", { level: 'MAY_CERTIFY_OTHERS', status: 'REVOKED' }],
        ["the only other certifier's household was never a member", { level: 'MAY_CERTIFY_OTHERS', status: 'NONE' }],
        ["the only other certifier is a sysadmin in a denied household", { level: 'MAY_CERTIFY_OTHERS', status: 'DENIED', role: 'SYSADMIN' }],
    ])('waits for the acknowledgement when %s', async (_label, other) => {
        const target = await person({ level: 'MAY_CERTIFY_OTHERS' });
        if (other) await person(other);

        const first = await post(target.id, 'BASIC');
        expect(first.status).toBe(409);
        expect((await first.json()).code).toBe(LAST_CERTIFIER_CODE);
        expect(await levelOf(target.id)).toBe('MAY_CERTIFY_OTHERS');

        expect((await post(target.id, 'BASIC', { acknowledgeLastCertifier: true })).status).toBe(200);
        expect(await levelOf(target.id)).toBe('BASIC');

        // With no certifier left, the Board can't set a lower level either.
        expect((await post(target.id, 'CERTIFIED')).status).toBe(403);
        expect(await levelOf(target.id)).toBe('BASIC');
    });

    it('leaves the levels that certifier gave other people as they were', async () => {
        const certifier = await person({ level: 'MAY_CERTIFY_OTHERS' });
        await person({ level: 'MAY_CERTIFY_OTHERS' });
        const certified = await person();
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: certifier.id, isBoardMember: false, isSysadmin: false } });
        expect((await post(certified.id, 'DOF')).status).toBe(200);
        expect(await levelOf(certified.id)).toBe('DOF');

        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true, isSysadmin: false } });
        expect((await post(certifier.id, 'BASIC')).status).toBe(200);
        expect(await levelOf(certifier.id)).toBe('BASIC');
        expect(await levelOf(certified.id)).toBe('DOF');
    });

    it('waits for the acknowledgement when the last certifier is themself in an inactive household', async () => {
        const target = await person({ level: 'MAY_CERTIFY_OTHERS', status: 'REVOKED' });
        expect((await post(target.id, 'BASIC')).status).toBe(409);
        expect((await post(target.id, 'BASIC', { acknowledgeLastCertifier: true })).status).toBe(200);
    });

    it.each<[string, Fields]>([
        ['another certifier in an active household', { level: 'MAY_CERTIFY_OTHERS' }],
        ['a sysadmin certifier whose household is not active', { level: 'MAY_CERTIFY_OTHERS', status: 'REVOKED', role: 'SYSADMIN' }],
    ])('saves at once when %s remains', async (_label, other) => {
        const target = await person({ level: 'MAY_CERTIFY_OTHERS' });
        await person(other);
        expect((await post(target.id, 'BASIC')).status).toBe(200);
        expect(await levelOf(target.id)).toBe('BASIC');
    });

    it('warns the second of two people lowering the last two certifiers at once', async () => {
        const first = await person({ level: 'MAY_CERTIFY_OTHERS' });
        const second = await person({ level: 'MAY_CERTIFY_OTHERS' });

        // Stands in for the first save: its level lowered and the tool locked, not yet committed.
        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        let locked!: (pid: number) => void;
        const held = new Promise<number>((r) => (locked = r));
        const holder = prisma.$transaction(async (tx) => {
            await tx.toolStatus.update({ where: { personId_toolId: { personId: first.id, toolId } }, data: { level: 'BASIC' } });
            await tx.$queryRaw`SELECT id FROM "Tool" WHERE id = ${toolId} FOR NO KEY UPDATE`;
            locked(await backendPid(tx));
            await released;
        }, { timeout: 15_000 });
        const holderPid = await held;

        const pending = post(second.id, 'BASIC');
        try {
            await waitersBehind(observer, holderPid);
        } finally {
            release();
            await holder;
        }

        const res = await pending;
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe(LAST_CERTIFIER_CODE);
        expect(await levelOf(second.id)).toBe('MAY_CERTIFY_OTHERS');
    });
});
