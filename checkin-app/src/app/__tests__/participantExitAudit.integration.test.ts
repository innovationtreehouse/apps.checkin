/**
 * @jest-environment node
 */
/**
 * A participant exit and its audit row commit together: a failed audit write
 * rolls the exit back rather than leaving an exit with no record of who made it.
 */

import { deleteAndReleaseHold, withdrawParticipant } from '@/lib/program/capacity';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { systemActor } from '@/lib/auditActor';
import { DELETE } from '@/app/api/programs/[id]/participants/route';
import { getServerSession } from 'next-auth/next';
import type { TxClient } from "@/lib/db-client";
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'exit-audit-tx-test';

describe('participant exit and its audit commit together', () => {
    let personId: number;
    let programId: number;

    async function wipe() {
        const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
        const ids = people.map((p) => p.id);
        const programs = await prisma.program.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const programIds = programs.map((p) => p.id);
        await prisma.auditLog.deleteMany({ where: { tableName: 'ProgramParticipant', secondaryAffectedEntity: { in: programIds } } });
        await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.program.deleteMany({ where: { id: { in: programIds } } });
        await prisma.person.deleteMany({ where: { id: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: people.map((p) => p.householdId).filter((h): h is number => h !== null) } } });
    }

    beforeEach(async () => {
        await wipe();
        personId = (await fixtureClient.person.create({ data: { email: `kid-${TAG}@example.com`, name: 'kid', isHouseholdLead: true, household: { create: { name: TAG } } } })).id;
        const leaderId = (await fixtureClient.person.create({ data: { email: `lead-${TAG}@example.com`, name: 'lead', isHouseholdLead: true, household: { create: { name: TAG } } } })).id;
        programId = (await prisma.program.create({
            data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2027-12-31'), ...fixtureProgramName(TAG), maxParticipants: 10 },
        })).id;
        await fixtureClient.programParticipant.create({ data: { programId, personId, status: 'ACTIVE', shopifyOrderId: '9001' } });
    });

    afterAll(wipe);

    const failingAudit = { actor: systemActor('cron:nightly'), record: () => { throw new Error('audit write failed'); } };
    const enrollment = () => prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId } } });
    const audits = () => prisma.auditLog.count({ where: { tableName: 'ProgramParticipant', secondaryAffectedEntity: programId } });

    it('keeps the row when a removal cannot write its audit', async () => {
        await expect(deleteAndReleaseHold(programId, personId, {}, undefined, { audit: failingAudit })).rejects.toThrow('audit write failed');

        expect((await enrollment())?.status).toBe('ACTIVE');
    });

    it('keeps the row ACTIVE when a withdrawal cannot write its audit', async () => {
        await expect(withdrawParticipant(programId, personId, {}, undefined, { audit: failingAudit })).rejects.toThrow('audit write failed');

        expect((await enrollment())?.status).toBe('ACTIVE');
    });

    it('commits the removal and its DELETE audit together', async () => {
        await deleteAndReleaseHold(programId, personId, {}, undefined, {
            audit: { actor: systemActor('cron:nightly'), record: (row) => ({ action: 'DELETE', oldData: row }) },
        });

        expect(await enrollment()).toBeNull();
        expect(await audits()).toBe(1);
    });

    describe('DELETE /api/programs/[id]/participants', () => {
        let adminId: number;
        let restore: () => void = () => {};
        let consoleError: jest.SpyInstance;

        /**
         * Make the audit write inside every transaction throw. A savepoint opened in it
         * runs on the same broken client: a real one would go through the spied root
         * `$transaction` and wait for a second connection.
         */
        function breakTransactionAudits() {
            const fail = () => Promise.reject(new Error('audit write failed'));
            const broken = (client: TxClient): TxClient => {
                const proxy: TxClient = new Proxy(client, {
                    get: (target, prop) => {
                        if (prop === 'auditLog') return { create: fail };
                        if (prop === '$transaction') return (fn: (tx: TxClient) => Promise<unknown>) => fn(proxy);
                        return Reflect.get(target, prop);
                    },
                });
                return proxy;
            };
            const realTransaction = prisma.$transaction.bind(prisma) as (fn: (tx: TxClient) => unknown, options?: unknown) => unknown;
            const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: (tx: TxClient) => unknown, options?: unknown) =>
                realTransaction((client) => fn(broken(client)), options)) as unknown as typeof prisma.$transaction);
            return () => spy.mockRestore();
        }

        const remove = (mode: 'remove' | 'withdraw') => DELETE(
            new Request(`http://localhost:4000/api/programs/${programId}/participants`, {
                method: 'DELETE',
                body: JSON.stringify({ personId: personId, mode }),
            }) as unknown as import('next/server').NextRequest,
            { params: Promise.resolve({ id: String(programId) }) } as unknown as never,
        );

        beforeEach(async () => {
            adminId = (await fixtureClient.person.create({ data: { email: `admin-${TAG}@example.com`, name: 'admin', isSysadmin: true, isHouseholdLead: true, household: { create: { name: TAG } } } })).id;
            await fixtureClient.programParticipant.update({ where: { programId_personId: { programId, personId } }, data: { status: 'PENDING', shopifyOrderId: null } });
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
            restore = breakTransactionAudits();
        });

        afterEach(() => {
            restore();
            jest.restoreAllMocks();
        });

        it.each(['remove', 'withdraw'] as const)('answers 500 and keeps the place when its %s audit cannot be written', async (mode) => {
            const res = await remove(mode);
            expect(res.status).toBe(500);
            expect(consoleError).toHaveBeenCalledWith('Enrollment deletion error:', expect.objectContaining({ message: 'audit write failed' }));
            const { count } = await prisma.errorLog.deleteMany({ where: { route: 'DELETE /api/programs/[id]/participants', message: 'audit write failed' } });
            expect(count).toBe(1);

            expect((await enrollment())?.status).toBe('PENDING');
            expect(await audits()).toBe(0);
        });
    });
});
