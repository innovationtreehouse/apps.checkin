/**
 * @jest-environment node
 */
/**
 * Integration Tests for program PATCH validation
 * Tests PATCH /api/programs/[id] validation: age bounds, maxParticipants
 * capacity floor, enum checks, announceOnOpen type, and announce trigger.
 */

import { PATCH } from '@/app/api/programs/[id]/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { signedIn } from '@/test-helpers/signedIn';
import { getServerSession } from 'next-auth/next';
import { notifyNewProgramAnnounced } from '@/lib/notifications';
import { logger } from '@/lib/logger';
import { fixtureProgramName } from '@/test-helpers/programName';
import { householdWithLead } from '@/test-helpers/householdLead';

const savedProgram = (id: number) => prisma.program.findUniqueOrThrow({ where: { id } });

// A new leader here meets the membership and clearance requirements; leaderEligibility has its own tests.
jest.mock('@/lib/programs/leaderEligibility', () => ({ ...jest.requireActual('@/lib/programs/leaderEligibility'), programLeaderIneligibility: jest.fn().mockResolvedValue(null) }));
// Mock NextAuth
jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));
jest.mock('@/lib/notifications', () => ({
    // Keep the real module (sendNotification etc.) and stub only the announce
    // fan-out. The fire-without-await edge does `notifyNewProgramAnnounced(...)
    // .catch(...)` — the stub must resolve so `.catch` is defined (a bare
    // jest.fn() returns undefined and throws).
    ...jest.requireActual('@/lib/notifications'),
    notifyNewProgramAnnounced: jest.fn().mockResolvedValue(undefined),
}));

const mockNotify = notifyNewProgramAnnounced as jest.Mock;
describe('Program Settings API Integration Tests', () => {
    let adminId: number;
    let leadId: number;
    let commonId: number;
    let newLeadId: number;
    
    let targetProgramId: number;

    beforeAll(async () => {
        // Clean up any leaked state
        const existingUsers = await prisma.person.findMany({
            where: { email: { contains: 'settings-api-test' } },
            select: { id: true }
        });
        const existingUserIds = existingUsers.map(u => u.id);

        await fixtureClient.programParticipant.deleteMany({
            where: { personId: { in: existingUserIds } }
        });
        await prisma.programVolunteer.deleteMany({
            where: { personId: { in: existingUserIds } }
        });

        await prisma.program.deleteMany({
            where: { name: { contains: 'Settings API Test' } }
        });
        
        await prisma.auditLog.deleteMany({
            where: { actorId: { in: existingUserIds } }
        });
        
        await prisma.person.deleteMany({
            where: { household: { householdMembers: { some: { id: { in: existingUserIds } } } } }
        });

        // Create Admin
        const admin = await fixtureClient.person.create({
            data: { email: 'admin-settings-api-test@example.com', name: 'Admin', isSysadmin: true, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        adminId = admin.id;

        // Create Lead
        const lead = await fixtureClient.person.create({
            data: { email: 'lead-settings-api-test@example.com', name: 'Lead', isDeclaredAdult: true, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        leadId = lead.id;

        // Create New Lead Candidate
        const newLead = await fixtureClient.person.create({
            data: { ...signedIn(), email: 'newlead-settings-api-test@example.com', name: 'New Lead', isDeclaredAdult: true, isHouseholdLead: true, household: { create: { name: "Test HH" } } }
        });
        newLeadId = newLead.id;

        // Create Common User
        const commonUser = await fixtureClient.person.create({
            data: { email: 'common-settings-api-test@example.com', name: 'Common', householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        commonId = commonUser.id;

        // Create mock program
        const program = await prisma.program.create({
            data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Settings API Test Program'), phase: 'PLANNING', leadMentorId: leadId }
        });
        targetProgramId = program.id;
    });

    afterAll(async () => {
        const existingUserIds = [adminId, leadId, newLeadId, commonId].filter(id => id !== undefined);

        // Participant cleanup mirrors the program sweep below — id-scoped alone
        // would FK-block deletion if an announce-case program ever enrolls anyone.
        await fixtureClient.programParticipant.deleteMany({
            where: { program: { name: { contains: 'Settings API Test' } } }
        });
        await prisma.event.deleteMany({
            where: { program: { name: { contains: 'Settings API Test' } } }
        });
        if (targetProgramId) {
            await fixtureClient.programParticipant.deleteMany({
                where: { programId: targetProgramId }
            });
            await prisma.event.deleteMany({
                where: { programId: targetProgramId }
            });
            // Id anchor: survives even if a test renames the program out of the
            // naming convention the sweep below depends on.
            await prisma.program.deleteMany({
                where: { id: targetProgramId }
            });
        }
        // Name sweep: the per-test programs the announce cases create.
        await prisma.program.deleteMany({
            where: { name: { contains: 'Settings API Test' } }
        });
        
        if (existingUserIds.length > 0) {
            await prisma.auditLog.deleteMany({
                where: { actorId: { in: existingUserIds } }
            });
            
            await prisma.person.deleteMany({
                where: { household: { householdMembers: { some: { id: { in: existingUserIds } } } } }
            });
        }
    });

    const createParams = (id: number) => ({ params: Promise.resolve({ id: id.toString() }) });

    describe('PATCH /api/programs/[id]', () => {
        it('should return 401 Unauthorized without session', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ phase: 'RUNNING' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(401);
        });

        it('should block common users from updating settings', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ name: 'Hacked Settings Program' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(403);
             
             const data = await res.json();
             expect(data.error).toMatch(/Forbidden/);
        });

        it('should allow the assigned lead mentor to update general settings', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ maxParticipants: 30, minAge: 15 })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.programId).toBe(targetProgramId);
             expect((await savedProgram(targetProgramId)).maxParticipants).toBe(30);
             expect((await savedProgram(targetProgramId)).minAge).toBe(15);
        });

        // The announce toggle is a lead-mentor setting: the route's gate allows lead mentors.
        it('should allow the lead mentor to flip announceOnOpen (persists round-trip)', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const onReq = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ announceOnOpen: true })
             });
             const onRes = await PATCH(onReq as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(onRes.status).toBe(200);
             expect((await savedProgram(targetProgramId)).announceOnOpen).toBe(true);

             const persisted = await prisma.program.findUnique({ where: { id: targetProgramId } });
             expect(persisted?.announceOnOpen).toBe(true);

             const offReq = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ announceOnOpen: false })
             });
             const offRes = await PATCH(offReq as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(offRes.status).toBe(200);
             expect((await savedProgram(targetProgramId)).announceOnOpen).toBe(false);
        });

        it('should block the lead mentor from reassigning the leadMentorId', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ leadMentorId: newLeadId }) // lead attempting to hand off control
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(403);
             
             const data = await res.json();
             expect(data.error).toBe('Forbidden: Only the Board can reassign Program Leaders');
        });

        it('refuses a sysadmin off the Board a new lead, and lets the form resend the current one', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
             const send = (leadMentorId: number) => PATCH(new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ leadMentorId }),
             }) as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);

             expect((await send(newLeadId)).status).toBe(403);
             const { leadMentorId: current } = await prisma.program.findUniqueOrThrow({ where: { id: targetProgramId } });
             expect(current).not.toBe(newLeadId);
             expect((await send(current!)).status).toBe(200);
        });

        it('should allow the Board to reassign the leadMentorId', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isBoardMember: true } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ leadMentorId: newLeadId, phase: 'RUNNING' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.programId).toBe(targetProgramId);
             expect((await savedProgram(targetProgramId)).leadMentorId).toBe(newLeadId);
             expect((await savedProgram(targetProgramId)).phase).toBe('RUNNING');
        });

        it('should reject a negative maxParticipants with 400', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ maxParticipants: -5 })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(400);
        });

        it('should reject a zero maxParticipants with 400', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ maxParticipants: 0 })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(400);
        });

        it('should reject shrinking maxParticipants below current enrollment and not persist it', async () => {
             // Enroll 2 participants.
             await fixtureClient.programParticipant.createMany({
                 data: [
                     { programId: targetProgramId, personId: commonId, status: 'ACTIVE' },
                     { programId: targetProgramId, personId: leadId, status: 'PENDING' },
                 ]
             });

             const before = await prisma.program.findUnique({ where: { id: targetProgramId } });

             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ maxParticipants: 1 }) // below enrollment of 2
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(400);

             const data = await res.json();
             expect(data.error).toMatch(/current enrollment of 2/);

             // Value did NOT persist.
             const after = await prisma.program.findUnique({ where: { id: targetProgramId } });
             expect(after?.maxParticipants).toBe(before?.maxParticipants);
        });

        it('should allow editing maxAge after creation', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ maxAge: 18 })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(200);

             expect((await savedProgram(targetProgramId)).maxAge).toBe(18);

             const persisted = await prisma.program.findUnique({ where: { id: targetProgramId } });
             expect(persisted?.maxAge).toBe(18);
        });

        it('should reject minAge greater than maxAge with 400', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ minAge: 30, maxAge: 10 })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
             expect(res.status).toBe(400);
        });

        it('should reject bad announceOnOpen / phase / enrollmentStatus values with 400, not 500', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             for (const body of [
                 { announceOnOpen: 'yes' },
                 { phase: 'upcoming' },          // enum values are uppercase
                 { enrollmentStatus: 'ajar' },
             ]) {
                 const req = new Request(`http://localhost:4000/api/programs/${targetProgramId}`, {
                     method: 'PATCH',
                     body: JSON.stringify(body)
                 });
                 const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(targetProgramId) as unknown as never);
                 expect(res.status).toBe(400);
             }
        });
    });

    // The settings PATCH is the lead-mentor edit surface and accepts phase /
    // enrollmentStatus / announceOnOpen, so it owns the same announce edge as
    // programs/[id] PATCH — see programAnnounceNotification.integration.test.ts.
    describe('announce trigger on PATCH /api/programs/[id]', () => {
        const patchSettings = async (id: number, body: Record<string, unknown>) => {
            const req = new Request(`http://localhost:4000/api/programs/${id}`, {
                method: 'PATCH',
                body: JSON.stringify(body)
            });
            return PATCH(req as unknown as import("next/server").NextRequest, createParams(id) as unknown as never);
        };

        beforeEach(() => {
            mockNotify.mockClear();
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        });

        it('fires once when the settings PATCH crosses INTO UPCOMING + OPEN (announceOnOpen: true)', async () => {
            const name = 'Settings API Test announce cross';
            const program = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), ...fixtureProgramName(name), leadMentorId: leadId, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), phase: 'PLANNING', enrollmentStatus: 'CLOSED', announceOnOpen: true }
            });
            await prisma.event.create({ data: { programId: program.id, name: 'E', startAt: new Date('2099-01-01'), endAt: new Date('2099-01-01') } });

            const res = await patchSettings(program.id, { phase: 'UPCOMING', enrollmentStatus: 'OPEN' });
            expect(res.status).toBe(200);
            expect(mockNotify).toHaveBeenCalledTimes(1);
            expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ name }));
        });

        it('fires once when announceOnOpen is enabled in the same request as the transition', async () => {
            // The realistic lead-mentor flow: tick the box and open enrollment in one save.
            const name = 'Settings API Test announce same-request';
            const program = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), ...fixtureProgramName(name), leadMentorId: leadId, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), phase: 'PLANNING', enrollmentStatus: 'CLOSED' }
            });
            await prisma.event.create({ data: { programId: program.id, name: 'E', startAt: new Date('2099-01-01'), endAt: new Date('2099-01-01') } });

            const res = await patchSettings(program.id, { announceOnOpen: true, phase: 'UPCOMING', enrollmentStatus: 'OPEN' });
            expect(res.status).toBe(200);
            expect(mockNotify).toHaveBeenCalledTimes(1);
            expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ name }));
        });

        it('does NOT fire on the same crossing with announceOnOpen at its false default (logs the skip)', async () => {
            const program = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Settings API Test announce default-off'), leadMentorId: leadId, phase: 'PLANNING', enrollmentStatus: 'CLOSED' }
            });
            await prisma.event.create({ data: { programId: program.id, name: 'E', startAt: new Date('2099-01-01'), endAt: new Date('2099-01-01') } });

            const infoSpy = jest.spyOn(logger, 'info');
            try {
                const res = await patchSettings(program.id, { phase: 'UPCOMING', enrollmentStatus: 'OPEN' });
                expect(res.status).toBe(200);
                expect(mockNotify).not.toHaveBeenCalled();
                // The skip leaves an audit breadcrumb — a silent no-send is the bug
                // this trigger exists to avoid.
                expect(infoSpy).toHaveBeenCalledWith(
                    expect.stringContaining(`Program ${program.id} reached UPCOMING+OPEN; announceOnOpen off`)
                );
            } finally {
                infoSpy.mockRestore();
            }
        });

        it('does NOT re-fire on a later edit while already UPCOMING + OPEN', async () => {
            const program = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Settings API Test announce already'), leadMentorId: leadId, phase: 'UPCOMING', enrollmentStatus: 'OPEN', announceOnOpen: true }
            });

            const res = await patchSettings(program.id, { name: 'Settings API Test announce already renamed' });
            expect(res.status).toBe(200);
            expect(mockNotify).not.toHaveBeenCalled();
        });

        it('does NOT fire when only phase flips to UPCOMING (enrollment still CLOSED)', async () => {
            const program = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Settings API Test announce phaseonly'), leadMentorId: leadId, phase: 'PLANNING', enrollmentStatus: 'CLOSED', announceOnOpen: true }
            });
            await prisma.event.create({ data: { programId: program.id, name: 'E', startAt: new Date('2099-01-01'), endAt: new Date('2099-01-01') } });

            const res = await patchSettings(program.id, { phase: 'UPCOMING' });
            expect(res.status).toBe(200);
            expect(mockNotify).not.toHaveBeenCalled();
        });

        it('does NOT fire when only enrollment flips to OPEN (phase still PLANNING)', async () => {
            const program = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Settings API Test announce enrollonly'), leadMentorId: leadId, phase: 'PLANNING', enrollmentStatus: 'CLOSED', announceOnOpen: true }
            });

            const res = await patchSettings(program.id, { enrollmentStatus: 'OPEN' });
            expect(res.status).toBe(200);
            expect(mockNotify).not.toHaveBeenCalled();
        });

        // The announcedAt claim is once-per-lifetime and the
        // blast is audited — same helper as programs/[id], asserted here so the
        // settings surface can't regress independently.
        it('does NOT re-fire after closing and reopening enrollment, and audits the one blast (F2/F6)', async () => {
            const program = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Settings API Test announce reopen'), leadMentorId: leadId, phase: 'PLANNING', enrollmentStatus: 'CLOSED', announceOnOpen: true }
            });
            await prisma.event.create({ data: { programId: program.id, name: 'E', startAt: new Date('2099-01-01'), endAt: new Date('2099-01-01') } });

            expect((await patchSettings(program.id, { phase: 'UPCOMING', enrollmentStatus: 'OPEN' })).status).toBe(200);
            expect(mockNotify).toHaveBeenCalledTimes(1);

            expect((await patchSettings(program.id, { enrollmentStatus: 'CLOSED' })).status).toBe(200);
            expect((await patchSettings(program.id, { enrollmentStatus: 'OPEN' })).status).toBe(200);
            expect(mockNotify).toHaveBeenCalledTimes(1);

            const persisted = await prisma.program.findUnique({ where: { id: program.id } });
            expect(persisted?.announcedAt).not.toBeNull();

            const rows = await prisma.auditLog.findMany({
                where: { tableName: 'Program', affectedEntityId: program.id, actorId: adminId },
            });
            const blastRows = rows.filter(
                (r) => (r.newData as { event?: string } | null)?.event === 'PROGRAM_ANNOUNCE_BLAST',
            );
            expect(blastRows).toHaveLength(1);
        });
    });
});
