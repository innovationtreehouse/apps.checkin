/**
 * @jest-environment node
 */
/**
 * A certifier's level change races a Board change on the same tool:
 * - the Board making the target a certifier: the route compares-and-sets on
 *   the level it read, so the certifier's write gets a 409 and changes nothing;
 * - the Board demoting the certifier: the route re-reads the certifier's own
 *   level under a row lock, so the write gets a 403 and changes nothing.
 *
 * Made deterministic by holding the Board's update uncommitted on one
 * connection until the certifier's write is blocked on that row lock.
 */
import { backendPid, waitersBehind } from '@checkin/pg-test-harness/lockGate';
import { PrismaPg } from '@prisma/adapter-pg';
import { POST } from '@/app/api/shop/certifications/route';
import { PrismaClient } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { toolNameFields } from '@/lib/shop/toolName';
import { getServerSession } from 'next-auth/next';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

const TAG = 'cert-concurrency-test';

// The holder and the write take both of the app pool's connections, so the gate polls on its own.
const observer = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

function postReq(body: Record<string, unknown>) {
    return {
        url: 'http://localhost:4000/api/shop/certifications',
        method: 'POST',
        headers: { get: () => null },
        json: jest.fn().mockResolvedValue(body),
    } as unknown as never;
}

describe('certification level change racing a certifier grant (real DB)', () => {
    let toolId: number;
    let certifierId: number;
    let targetId: number;
    const householdIds: number[] = [];

    beforeAll(async () => {
        toolId = (await prisma.tool.create({ data: toolNameFields(`Tool ${TAG}`) })).id;
        const certifier = await fixtureClient.person.create({
            data: {
                email: `certifier-${TAG}@example.com`, name: 'Race Certifier',
                householdId: await householdWithLead(fixtureClient, { name: 'Test HH', orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'ACTIVE' } } }),
                toolStatuses: { create: { toolId, level: 'MAY_CERTIFY_OTHERS' } },
            },
        });
        const target = await fixtureClient.person.create({
            data: {
                email: `target-${TAG}@example.com`, name: 'Race Target',
                isHouseholdLead: true,
                household: { create: { name: 'Test HH', orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'ACTIVE' } } } },
                toolStatuses: { create: { toolId, level: 'CERTIFIED' } },
            },
        });
        certifierId = certifier.id;
        targetId = target.id;
        householdIds.push(certifier.householdId, target.householdId);
    });

    afterAll(async () => {
        await observer.$disconnect();
        await prisma.auditLog.deleteMany({ where: { actorId: { in: [certifierId, targetId] } } });
        await prisma.toolStatus.deleteMany({ where: { toolId } });
        await prisma.tool.deleteMany({ where: { id: toolId } });
        await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { id: { in: [certifierId, targetId] } } } } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    });

    it('refuses the certifier write with 409 and keeps the certifier level', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: certifierId } });

        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        let locked!: (pid: number) => void;
        const held = new Promise<number>((r) => (locked = r));
        const holder = prisma.$transaction(async (tx) => {
            await tx.toolStatus.update({
                where: { personId_toolId: { personId: targetId, toolId } },
                data: { level: 'MAY_CERTIFY_OTHERS' },
            });
            locked(await backendPid(tx));
            await released;
        }, { timeout: 15_000 });
        const holderPid = await held;

        const pending = POST(postReq({ personId: targetId, toolId, level: 'BASIC' })) as Promise<Response>;
        try {
            await waitersBehind(observer, holderPid);
        } finally {
            release();
            await holder;
        }

        const res = await pending;
        expect(res.status).toBe(409);

        const row = await prisma.toolStatus.findUnique({ where: { personId_toolId: { personId: targetId, toolId } } });
        expect(row?.level).toBe('MAY_CERTIFY_OTHERS');
        const writes = await prisma.auditLog.findMany({ where: { actorId: certifierId, tableName: 'ToolStatus' } });
        expect(writes).toHaveLength(0);
    });

    it('refuses the write with 403 when the certifier is demoted first, and leaves the target unchanged', async () => {
        await prisma.toolStatus.update({
            where: { personId_toolId: { personId: targetId, toolId } },
            data: { level: 'CERTIFIED' },
        });
        await prisma.toolStatus.update({
            where: { personId_toolId: { personId: certifierId, toolId } },
            data: { level: 'MAY_CERTIFY_OTHERS' },
        });
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: certifierId } });

        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        let locked!: (pid: number) => void;
        const held = new Promise<number>((r) => (locked = r));
        const holder = prisma.$transaction(async (tx) => {
            await tx.toolStatus.update({
                where: { personId_toolId: { personId: certifierId, toolId } },
                data: { level: 'CERTIFIED' },
            });
            locked(await backendPid(tx));
            await released;
        }, { timeout: 15_000 });
        const holderPid = await held;

        const pending = POST(postReq({ personId: targetId, toolId, level: 'BASIC' })) as Promise<Response>;
        try {
            await waitersBehind(observer, holderPid);
        } finally {
            release();
            await holder;
        }

        const res = await pending;
        expect(res.status).toBe(403);

        const row = await prisma.toolStatus.findUnique({ where: { personId_toolId: { personId: targetId, toolId } } });
        expect(row?.level).toBe('CERTIFIED');
        const writes = await prisma.auditLog.findMany({ where: { actorId: certifierId, tableName: 'ToolStatus' } });
        expect(writes).toHaveLength(0);
    });
});
