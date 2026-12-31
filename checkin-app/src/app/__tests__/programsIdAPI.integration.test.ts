/**
 * @jest-environment node
 */
/**
 * Integration Tests for Individual Program API
 * Tests GET and PATCH /api/programs/[id] for viewing and updating a specific program
 */

import { GET, PATCH } from '@/app/api/programs/[id]/route';
import { GET as getMine } from '@/app/api/programs/mine/route';
import { todoCounts } from '@/lib/nav/todoCounts';
import type { AuthenticatedUser } from '@/types/auth';
import { enqueueToList } from '@/lib/emailOutbox';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { signedIn } from '@/test-helpers/signedIn';
import { snapshotBoardSettings, setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { getServerSession } from 'next-auth/next';
import { ORG_DOMAIN } from '@/lib/config';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

const savedProgram = (id: number) => prisma.program.findUniqueOrThrow({ where: { id } });

// A new leader here meets the membership and clearance requirements; leaderEligibility has its own tests.
jest.mock('@/lib/programs/leaderEligibility', () => ({ ...jest.requireActual('@/lib/programs/leaderEligibility'), programLeaderIneligibility: jest.fn().mockResolvedValue(null) }));
// Mock NextAuth
jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));
jest.mock('@/lib/emailOutbox', () => ({
    ...jest.requireActual('@/lib/emailOutbox'),
    enqueueToList: jest.fn().mockResolvedValue(0),
    deliverOutbox: jest.fn(),
}));
describe('Individual Program API Integration Tests', () => {
    let adminId: number;
    let leadId: number;
    let commonId: number;
    let memberId: number;
    let memberHouseholdId: number;
    let enrolledId: number;
    let parentId: number;
    let siblingId: number;
    let publicProgramId: number;
    let orgMemberOnlyProgramId: number;
    let publicMemberOnlyProgramId: number;

    // Distinctive name we assert NEVER appears in an anonymous response — the
    // roster/association leak is closed iff this string is absent.
    const ENROLLED_NAME = 'Roster Leak Canary';
    const PARENT_NAME = 'Roster Parent Canary';
    const PARENT_EMAIL = 'parent-prog-id-api-test@example.com';
    const PARENT_PHONE = '5125551234';
    const SIBLING_NAME = 'Roster Sibling Canary';

    beforeAll(async () => {
        // Clean up any leaked state
        const existingUsers = await prisma.person.findMany({
            where: { email: { contains: 'prog-id-api-test' } },
            select: { id: true, householdId: true }
        });
        const existingUserIds = existingUsers.map(u => u.id);
        const existingHouseholdIds = existingUsers.map(u => u.householdId);

        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: existingHouseholdIds } });

        await fixtureClient.programParticipant.deleteMany({
            where: { personId: { in: existingUserIds } }
        });
        await prisma.programVolunteer.deleteMany({
            where: { personId: { in: existingUserIds } }
        });

        await prisma.program.deleteMany({
            where: { name: { contains: 'Prog ID API Test' } }
        });
        
        await prisma.auditLog.deleteMany({
            where: { actorId: { in: existingUserIds } }
        });
        
        await prisma.person.deleteMany({
            where: { household: { householdMembers: { some: { id: { in: existingUserIds } } } } }
        });

        // Create Admin
        const admin = await fixtureClient.person.create({
            data: { email: 'admin-prog-id-api-test@example.com', name: 'Admin', isSysadmin: true, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        adminId = admin.id;

        // Create Lead
        const lead = await fixtureClient.person.create({
            data: { email: 'lead-prog-id-api-test@example.com', name: 'Lead', householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        leadId = lead.id;

        // Create Common User (no membership)
        const commonUser = await fixtureClient.person.create({
            data: { email: 'common-prog-id-api-test@example.com', name: 'Common', householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        commonId = commonUser.id;

        // Create Member User (household holds an active membership)
        const memberUser = await fixtureClient.person.create({
            data: {
                email: 'member-prog-id-api-test@example.com',
                name: 'Member',
                isHouseholdLead: true,
                household: {
                    create: {
                        name: "Test HH",
                        orgMembership: {
                            create: {
                                status: 'ACTIVE',
                                memberSince: new Date()
                            }
                        }
                    }
                }
            },
            select: { id: true, householdId: true }
        });
        memberId = memberUser.id;
        memberHouseholdId = memberUser.householdId;

        // Create mock programs
        const publicProgram = await prisma.program.create({
            data: { appliesToYear: new Date(Date.now() + 45 * 24 * 60 * 60 * 1000).getUTCFullYear() - 1, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), ...fixtureProgramName('Public Prog ID API Test'), phase: 'RUNNING', orgMemberOnly: false, leadMentorId: leadId }
        });
        publicProgramId = publicProgram.id;

        const orgMemberOnlyProgram = await prisma.program.create({
            data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Member Only Prog ID API Test'), phase: 'RUNNING', orgMemberOnly: true, leadMentorId: leadId }
        });
        orgMemberOnlyProgramId = orgMemberOnlyProgram.id;

        const publicMemberOnlyProgram = await prisma.program.create({
            data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Public Member Only Prog ID API Test'), phase: 'RUNNING', orgMemberOnly: true, publiclyVisible: true, leadMentorId: leadId }
        });
        publicMemberOnlyProgramId = publicMemberOnlyProgram.id;

        // The enrolled kid's parent, the household's lead, so the roster's parent
        // band has something to deliver.
        const parent = await fixtureClient.person.create({
            data: {
                email: PARENT_EMAIL,
                name: PARENT_NAME,
                phone: PARENT_PHONE,
                isHouseholdLead: true,
                household: { create: { name: "Test HH" } },
            }
        });
        parentId = parent.id;
        // Enroll a participant with a recognizable name into the public program so
        // the leak tests have a roster identity to look for.
        const enrolled = await fixtureClient.person.create({
            data: { email: 'enrolled-prog-id-api-test@example.com', name: ENROLLED_NAME, householdId: parent.householdId },
            select: { id: true, householdId: true }
        });
        enrolledId = enrolled.id;
        await fixtureClient.programParticipant.create({
            data: { programId: publicProgramId, personId: enrolledId, status: 'ACTIVE' }
        });

        // A second member of the same household who is NOT a lead — the roster must
        // not list them as a parent.
        const sibling = await fixtureClient.person.create({
            data: { email: 'sibling-prog-id-api-test@example.com', name: SIBLING_NAME, householdId: enrolled.householdId }
        });
        siblingId = sibling.id;

        // The parent also volunteers. This is the row that resolves
        // their_program_households, so a widened volunteer select would put
        // personal-tier fields on the wire here — see the narrowing pin below.
        await prisma.programVolunteer.create({
            data: { programId: publicProgramId, personId: parentId, isCore: true }
        });
    });

    afterAll(async () => {
        const existingUserIds = [adminId, leadId, commonId, memberId, enrolledId, parentId, siblingId];

        if (memberHouseholdId) {
            await deleteMembershipsWithDependents(fixtureClient, { householdId: memberHouseholdId });
        }

        const validProgramIds = [publicProgramId, orgMemberOnlyProgramId, publicMemberOnlyProgramId].filter(id => id !== undefined);
        if (validProgramIds.length > 0) {
            // ProgramParticipant/ProgramVolunteer have no cascade — clear the
            // roster rows before the program.
            await fixtureClient.programParticipant.deleteMany({
                where: { programId: { in: validProgramIds } }
            });
            await prisma.programVolunteer.deleteMany({
                where: { programId: { in: validProgramIds } }
            });
            await prisma.program.deleteMany({
                where: { id: { in: validProgramIds } }
            });
        }
        
        await prisma.auditLog.deleteMany({
            where: { actorId: { in: existingUserIds } }
        });
        
        await prisma.person.deleteMany({
            where: { household: { householdMembers: { some: { id: { in: existingUserIds } } } } }
        });
    });

    // Helper function to mock Next.js App Router params
    const createParams = (id: number) => ({ params: Promise.resolve({ id: id.toString() }) });

    describe('GET /api/programs/[id]', () => {
        it('should allow unauthenticated users to view public programs', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.name).toBe('Public Prog ID API Test');
        });

        it('tells every caller why a new claim would be refused', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);
             const base = { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2999-12-31'), phase: 'RUNNING' as const, enrollmentStatus: 'OPEN' as const, leadMentorId: leadId };
             const [open, full, ended] = await Promise.all([
                 prisma.program.create({ data: { ...base, ...fixtureProgramName('Open Prog ID API Test'), offSaleAt: new Date('2999-01-01'), maxParticipants: 5 } }),
                 prisma.program.create({ data: { ...base, ...fixtureProgramName('Full Prog ID API Test'), offSaleAt: new Date('2999-01-01'), maxParticipants: 0 } }),
                 prisma.program.create({ data: { ...base, ...fixtureProgramName('Ended Prog ID API Test'), offSaleAt: new Date('2020-01-01') } }),
             ]);
             try {
                 const closedBy = async (id: number) => {
                     const req = new Request(`http://localhost:4000/api/programs/${id}`, { method: 'GET' });
                     const res = await GET(req as unknown as import("next/server").NextRequest, createParams(id) as unknown as never);
                     return (await res.json()).enrollmentClosedBy;
                 };
                 expect(await closedBy(open.id)).toBeNull();
                 expect(await closedBy(full.id)).toBe('FULL');
                 expect(await closedBy(ended.id)).toBe('SALE_ENDED');
                 expect(await closedBy(publicProgramId)).toBe('CLOSED');
             } finally {
                 await prisma.program.deleteMany({ where: { id: { in: [open.id, full.id, ended.id] } } });
             }
        });

        it('should return 404 Not Found for invalid program ID', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId } });

             const req = new Request('http://localhost:4000/api/programs/999999', { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(999999) as unknown as never);
             expect(res.status).toBe(404);
        });

        it('should allow common users to view public programs', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.name).toBe('Public Prog ID API Test');
             expect(data.leadMentor.id).toBe(leadId);
        });

        it('answers a common user on a hidden member-only program exactly as for a missing id', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });
             const get = (id: number) => GET(new Request(`http://localhost:4000/api/programs/${id}`, { method: 'GET' }) as unknown as import("next/server").NextRequest, createParams(id) as unknown as never);

             const hidden = await get(orgMemberOnlyProgramId);
             const missing = await get(2147483647);
             expect(hidden.status).toBe(404);
             expect(missing.status).toBe(404);
             expect(await hidden.json()).toEqual(await missing.json());
        });

        it('should allow active members to view member-only programs', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: memberId } });

             const req = new Request(`http://localhost:4000/api/programs/${orgMemberOnlyProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(orgMemberOnlyProgramId) as unknown as never);
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.name).toBe('Member Only Prog ID API Test');
        });

        it('should allow admins to view member-only programs without active membership', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${orgMemberOnlyProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(orgMemberOnlyProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.name).toBe('Member Only Prog ID API Test');
        });

        it('lets an unauthenticated caller view a publiclyVisible members-only program, roster still hidden', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);

             const req = new Request(`http://localhost:4000/api/programs/${publicMemberOnlyProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicMemberOnlyProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.name).toBe('Public Member Only Prog ID API Test');
             // The join gate lives on the enrollment route, not the view — the roster
             // association gate still hides participants/volunteers from a non-member.
             expect(data.participants).toBeUndefined();
             expect(data.volunteers).toBeUndefined();
        });

        it('lets a common (non-member) user view a publiclyVisible members-only program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicMemberOnlyProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicMemberOnlyProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.name).toBe('Public Member Only Prog ID API Test');
        });

        // ── Roster / association leak ───────────────────────────────────────────────
        // ProgramParticipant rows + Participant.name are tier 'public', so per-field
        // stripping cannot hide WHO is enrolled. The route gates the association:
        // anonymous/non-enrolled get metadata + counts only, never the roster.
        it('does NOT leak the participant roster to an unauthenticated caller', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             // Metadata still flows (public catalog/registration page).
             expect(data.name).toBe('Public Prog ID API Test');
             // Roster rows are absent — no participant/volunteer arrays at all.
             expect(data.participants).toBeUndefined();
             expect(data.volunteers).toBeUndefined();
             // The enrolled identity must not appear anywhere in the payload —
             // nor the parent's, who rides the same roster rows.
             expect(JSON.stringify(data)).not.toContain(ENROLLED_NAME);
             expect(JSON.stringify(data)).not.toContain(PARENT_NAME);
             expect(JSON.stringify(data)).not.toContain(PARENT_PHONE);
             // Capacity is preserved via an aggregate count, not the rows.
             expect(data._count?.participants).toBe(1);
        });

        it('does NOT leak the roster to a plain authenticated non-enrolled caller', async () => {
             // memberId is authenticated but not enrolled in / staffing this program.
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: memberId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.name).toBe('Public Prog ID API Test');
             expect(data.participants).toBeUndefined();
             expect(JSON.stringify(data)).not.toContain(ENROLLED_NAME);
             expect(JSON.stringify(data)).not.toContain(PARENT_NAME);
        });

        it('returns the roster to the program lead mentor (staff tier)', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(Array.isArray(data.participants)).toBe(true);
             expect(data.participants.some((p: { personId: number }) => p.personId === enrolledId)).toBe(true);
             expect(JSON.stringify(data)).toContain(ENROLLED_NAME);
        });

        // ── Parent contact band ────────────────────────────────────────────────────
        // Runs the REAL stack (handler -> registry -> scopesHeld -> stripBag), so it
        // proves the their_program_households:pii grant actually delivers, not just
        // that the select asked for it.
        it('delivers the parents (household leads only) to the program lead mentor', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             const row = data.participants.find((p: { personId: number }) => p.personId === enrolledId);
             const parents = row.person.household.householdMembers;
             // The non-lead sibling is filtered out by the select.
             expect(parents.map((m: { id: number }) => m.id)).toEqual([parentId]);
             expect(parents[0].name).toBe(PARENT_NAME);
             expect(parents[0].phone).toBe(PARENT_PHONE);
             expect(parents[0].email).toBe(PARENT_EMAIL);
             expect(JSON.stringify(data)).not.toContain(SIBLING_NAME);
        });

        it('strips the parents contact details for an enrolled non-staff caller', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: enrolledId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             const row = data.participants.find((p: { personId: number }) => p.personId === enrolledId);
             const parents = row.person.household.householdMembers;
             expect(parents[0].name).toBe(PARENT_NAME); // public tier survives
             expect(parents[0].phone).toBeUndefined();
             expect(parents[0].email).toBeUndefined();
        });

        // Pins the narrow selects. A parent-volunteer's Person
        // row resolves their_program_households, and this view holds :pii + :personal
        // on it — so only the select keeps dateOfBirth/allergies/googleId off the
        // wire. Widening either select fails here with the offending keys named.
        it('keeps the volunteer and leadMentor Person rows narrow for a parent-volunteer', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             const SELECTED = ['id', 'name', 'email'];
             const vol = data.volunteers.find((v: { personId: number }) => v.personId === parentId);
             expect(vol).toBeDefined();
             expect(Object.keys(vol.person).filter(k => !SELECTED.includes(k))).toEqual([]);
             expect(Object.keys(data.leadMentor).filter(k => !SELECTED.includes(k))).toEqual([]);
        });

        it('returns the roster to an enrolled participant (their own household)', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: enrolledId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(Array.isArray(data.participants)).toBe(true);
             expect(data.participants.some((p: { personId: number }) => p.personId === enrolledId)).toBe(true);
        });

        it('gates the roster by the household in the DB, not a stale session claim', async () => {
             const enrolledHh = (await prisma.person.findUniqueOrThrow({ where: { id: enrolledId } })).householdId;
             const movedLead = await fixtureClient.person.create({
                 data: { email: 'moved-lead-prog-id-api-test@example.com', name: 'Moved Lead', isHouseholdLead: true, isDeclaredAdult: true, household: { create: { name: 'Moved HH' } } },
             });
             try {
                 // The session still claims the household the lead has left.
                 (getServerSession as jest.Mock).mockResolvedValue({ user: { id: movedLead.id, householdId: enrolledHh } });

                 const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
                 const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
                 expect(res.status).toBe(200);

                 const data = await res.json();
                 expect(data.participants).toBeUndefined();
                 expect(data.volunteers).toBeUndefined();
             } finally {
                 await prisma.person.delete({ where: { id: movedLead.id } });
                 await prisma.household.delete({ where: { id: movedLead.householdId } });
             }
        });
    });

    // ── ops-stg ACCESS GATE ─────────────────────────────────────────────────────
    // GET /api/programs/[id] is registered `authorize: 'public'` (security/registry.ts)
    // and returns real enrolled participants' names/household/emergency-contact data —
    // exactly the surface an anonymous `curl` against a copy of PRODUCTION data must
    // never reach. `authorize: 'public'` unconditionally admits every caller regardless
    // of session state, so the gate has to be enforced ahead of that check
    // (resolveAccess in security/access-resolvers.ts), not only in authenticateRequest —
    // this describe pins that, run against the REAL route (handler() ->
    // registry -> resolveAccess -> stripBag), not a mock of the gate.
    describe('GET /api/programs/[id] — ops-stg access gate (authorize:"public" does not bypass staging)', () => {
        const CHECKIN_ENV_BEFORE = process.env.CHECKIN_ENV;

        beforeEach(() => {
            process.env.CHECKIN_ENV = 'stg';
        });

        afterAll(() => {
            if (CHECKIN_ENV_BEFORE === undefined) delete process.env.CHECKIN_ENV;
            else process.env.CHECKIN_ENV = CHECKIN_ENV_BEFORE;
        });

        it('DENIES an anonymous caller', async () => {
            (getServerSession as jest.Mock).mockResolvedValue(null);

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);

            expect(res.status).not.toBe(200);
            expect(res.status).toBe(401);
            // Belt-and-suspenders: even if the status assertion above were wrong, the
            // roster identity must never appear in the body.
            const text = await res.text();
            expect(text).not.toContain(ENROLLED_NAME);
        });

        it('DENIES an authenticated non-org caller with canAccessStaging unset (false)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId, hd: 'gmail.com', emailVerified: true, canAccessStaging: false } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);

            expect(res.status).toBe(401);
        });

        it('DENIES an authenticated non-org caller whose emailVerified is false, even with the right hd', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId, hd: ORG_DOMAIN, emailVerified: false } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);

            expect(res.status).toBe(401);
        });

        it('ALLOWS an authenticated non-org caller with canAccessStaging=true (the sysadmin-settable escape hatch)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId, hd: 'gmail.com', emailVerified: true, canAccessStaging: true } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);

            expect(res.status).toBe(200);
        });

        it('ALLOWS a verified org member', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId, hd: ORG_DOMAIN, emailVerified: true } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);

            expect(res.status).toBe(200);
        });

        it('is inert outside staging (CHECKIN_ENV not stg): the same anonymous request that gets denied above still succeeds', async () => {
            process.env.CHECKIN_ENV = 'prod';
            (getServerSession as jest.Mock).mockResolvedValue(null);

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);

            expect(res.status).toBe(200);
        });
    });

    // viewerIsMember / viewerMemberPricingEligible: additive, session-only fields
    // computed AFTER the registry response (see route.ts) — membership pricing
    // applies only when the buyer's membership covers the program's whole run.
    describe('GET /api/programs/[id] — viewer membership-pricing fields', () => {
        let restoreBoardSettings: () => Promise<void> = async () => {};
        let pastBoundaryProgramId: number;
        const DAY_MS = 24 * 60 * 60 * 1000;
        // Inside the 2-month renewal lead window relative to "now" — irrelevant
        // here (memberId's household has no renewal process, so it's never
        // "settled"), but kept consistent with the other duration tests.
        const boundary = new Date(Date.now() + 45 * DAY_MS);

        beforeAll(async () => {
            restoreBoardSettings = await snapshotBoardSettings();
            await prisma.boardSettings.upsert({
                where: { id: 1 },
                create: { id: 1, orgMembershipYearBoundary: boundary, bgRecheckMonths: 12 },
                update: { orgMembershipYearBoundary: boundary },
            });

            const pastBoundaryProgram = await prisma.program.create({
                data: { leadMentorId: leadId, appliesToYear: boundary.getUTCFullYear(), offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), ...fixtureProgramName('Past Boundary Prog ID API Test'), phase: 'UPCOMING', endAt: new Date(boundary.getTime() + 10 * DAY_MS) },
            });
            pastBoundaryProgramId = pastBoundaryProgram.id;
        });

        afterAll(async () => {
            await prisma.program.delete({ where: { id: pastBoundaryProgramId } });
            await restoreBoardSettings();
        });

        it('an unrenewed member sees viewerIsMember: true and viewerMemberPricingEligible: false for a program past their boundary', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: memberId } });

            const req = new Request(`http://localhost:4000/api/programs/${pastBoundaryProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(pastBoundaryProgramId) as unknown as never);
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.viewerIsMember).toBe(true);
            expect(data.viewerMemberPricingEligible).toBe(false);
        });

        it('omits both fields for an anonymous caller', async () => {
            (getServerSession as jest.Mock).mockResolvedValue(null);

            const req = new Request(`http://localhost:4000/api/programs/${pastBoundaryProgramId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(pastBoundaryProgramId) as unknown as never);
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.viewerIsMember).toBeUndefined();
            expect(data.viewerMemberPricingEligible).toBeUndefined();
        });

        // A stated year sets the coverage date: a program running past the boundary but
        // stated in the year that closes at it is priced through that boundary only.
        it('prices a program by its stated membership year, not its end date, and returns the year', async () => {
            const statedYear = boundary.getUTCFullYear() - 1;
            const stated = await prisma.program.create({
                data: { leadMentorId: leadId, appliesToYear: statedYear, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), ...fixtureProgramName('Stated Year Prog ID API Test'), phase: 'UPCOMING', endAt: new Date(boundary.getTime() + 10 * DAY_MS) },
            });
            try {
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: memberId } });

                const req = new Request(`http://localhost:4000/api/programs/${stated.id}`, { method: 'GET' });
                const res = await GET(req as unknown as import("next/server").NextRequest, createParams(stated.id) as unknown as never);
                expect(res.status).toBe(200);

                const data = await res.json();
                expect(data.appliesToYear).toBe(statedYear);
                expect(data.viewerMemberPricingEligible).toBe(true);
            } finally {
                await prisma.program.delete({ where: { id: stated.id } });
            }
        });

        // Membership fee paid, background check still with the board. Not a member
        // (nothing else in the app treats them as one), but priced as one and
        // admitted to members-only programs. Paid BEFORE the renewal window opened
        // (an in-window payment buys the coming year), so coverage stops at
        // the upcoming boundary and the past-boundary case below still bites.
        describe('a household that has paid but is awaiting background clearance', () => {
            let paidPendingId: number;
            let paidPendingHouseholdId: number;
            const paidBeforeWindow = new Date(Date.now() - 90 * DAY_MS);

            beforeAll(async () => {
                const person = await fixtureClient.person.create({
                    data: {
                        email: 'paid-pending-prog-id-api-test@example.com',
                        name: 'Paid Pending',
                        isHouseholdLead: true,
                        household: {
                            create: {
                                name: 'Test HH',
                                orgMembership: {
                                    create: {
                                        memberSince: new Date("2026-01-01"),
                                        status: 'NONE',
                                        processes: { create: { kind: 'INITIAL', membershipYear: boundary.getUTCFullYear() - 1, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE'), paidAt: paidBeforeWindow, stageEnteredAt: paidBeforeWindow, appliesToYear: boundary.getUTCFullYear() - 1 } },
                                    },
                                },
                            },
                        },
                    },
                    select: { id: true, householdId: true },
                });
                paidPendingId = person.id;
                paidPendingHouseholdId = person.householdId;
            });

            afterAll(async () => {
                await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: paidPendingHouseholdId } } });
                await deleteMembershipsWithDependents(fixtureClient, { householdId: paidPendingHouseholdId });
                await prisma.person.deleteMany({ where: { id: paidPendingId } });
            });

            it('gets member pricing but is NOT reported as a member', async () => {
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: paidPendingId } });

                const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
                const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
                expect(res.status).toBe(200);

                const data = await res.json();
                expect(data.viewerIsMember).toBe(false);
                expect(data.viewerMemberPricingEligible).toBe(true);
            });

            it('loses member pricing for a program running past their membership-year boundary', async () => {
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: paidPendingId } });

                const req = new Request(`http://localhost:4000/api/programs/${pastBoundaryProgramId}`, { method: 'GET' });
                const res = await GET(req as unknown as import("next/server").NextRequest, createParams(pastBoundaryProgramId) as unknown as never);
                expect(res.status).toBe(200);

                const data = await res.json();
                expect(data.viewerMemberPricingEligible).toBe(false);
            });

            it('is admitted to a members-only program', async () => {
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: paidPendingId } });

                const req = new Request(`http://localhost:4000/api/programs/${orgMemberOnlyProgramId}`, { method: 'GET' });
                const res = await GET(req as unknown as import("next/server").NextRequest, createParams(orgMemberOnlyProgramId) as unknown as never);
                expect(res.status).toBe(200);
            });

            // Must run last in this block: it moves the process off PENDING_BG_CLEARANCE.
            it('an unpaid application in review gets neither member pricing nor members-only access', async () => {
                await fixtureClient.orgMembershipProcess.updateMany({
                    where: { orgMembership: { householdId: paidPendingHouseholdId } },
                    data: { ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), paidAt: null },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: paidPendingId } });

                const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, { method: 'GET' });
                const res = await GET(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
                const data = await res.json();
                expect(data.viewerMemberPricingEligible).toBe(false);

                const memberOnlyReq = new Request(`http://localhost:4000/api/programs/${orgMemberOnlyProgramId}`, { method: 'GET' });
                const memberOnlyRes = await GET(memberOnlyReq as unknown as import("next/server").NextRequest, createParams(orgMemberOnlyProgramId) as unknown as never);
                expect(memberOnlyRes.status).toBe(404);
            });
        });
    });

    describe('PATCH /api/programs/[id]', () => {
        it('should return 401 Unauthorized without session', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ name: 'Hacked' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(401);
        });

        // A bad-parse id (malformed input) returns 400, matching GET — NOT the
        // 404 reserved for a valid id with no matching row. Checked before the
        // not-found/forbidden gates, so even an admin gets 400.
        it('refuses an unparseable program ID at admission, as every program-lead-mentor route does', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const badParams = { params: Promise.resolve({ id: 'abc' }) };
             const req = new Request('http://localhost:4000/api/programs/abc', {
                 method: 'PATCH',
                 body: JSON.stringify({ name: 'Nope' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, badParams as unknown as never);
             expect(res.status).toBe(403);
        });

        it('should block common users from updating a program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ name: 'Hacked' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(403);
        });

        it('refuses the leader of another program, changing nothing', async () => {
             await prisma.program.update({ where: { id: orgMemberOnlyProgramId }, data: { leadMentorId: commonId } });
             try {
                 (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });
                 const before = await savedProgram(publicProgramId);
                 const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                     method: 'PATCH',
                     body: JSON.stringify({ maxParticipants: 7 })
                 });
                 const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
                 expect(res.status).toBe(403);
                 expect(await savedProgram(publicProgramId)).toEqual(before);
             } finally {
                 await prisma.program.update({ where: { id: orgMemberOnlyProgramId }, data: { leadMentorId: leadId } });
             }
        });

        it('should allow the assigned lead mentor to update a program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ maxParticipants: 50 })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect((await savedProgram(publicProgramId)).maxParticipants).toBe(50);
             // No Shopify variant on this program — capacity propagation never engages.
             expect(data.warning).toBeUndefined();
        });

        it('refuses a sysadmin who is not on the Board ending a program before its end date (403)', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ phase: 'FINISHED' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(403);
             expect((await res.json()).error).toMatch(/Only the Board/);
             expect((await prisma.program.findUnique({ where: { id: publicProgramId } }))?.phase).toBe('RUNNING');
        });

        it('lets the Board end a program before its end date', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true, isBoardMember: true } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ phase: 'FINISHED' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(200);

             expect((await savedProgram(publicProgramId)).phase).toBe('FINISHED');
        });

        // publiclyVisible is meaningless for a public program; the route clamps it so
        // an API caller can't store the nonsense "public-but-publiclyVisible" row.
        it('clamps publiclyVisible to false when PATCHed onto a public (non-members-only) program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
             const prog = await prisma.program.create({
                 data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Clamp Public Prog ID API Test'), phase: 'RUNNING', orgMemberOnly: false, publiclyVisible: false, leadMentorId: leadId },
             });
             try {
                 const req = new Request(`http://localhost:4000/api/programs/${prog.id}`, { method: 'PATCH', body: JSON.stringify({ publiclyVisible: true }) });
                 const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(prog.id) as unknown as never);
                 expect(res.status).toBe(200);
                 const row = await prisma.program.findUnique({ where: { id: prog.id } });
                 expect(row?.publiclyVisible).toBe(false);
             } finally {
                 await prisma.program.delete({ where: { id: prog.id } });
             }
        });

        // Flipping orgMemberOnly off must drop a stale publiclyVisible, or the program
        // reads as members-only-and-public — the exact nonsense state.
        it('clears publiclyVisible when a members-only program is flipped to public', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
             const prog = await prisma.program.create({
                 data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Clamp Flip Prog ID API Test'), phase: 'RUNNING', orgMemberOnly: true, publiclyVisible: true, leadMentorId: leadId },
             });
             try {
                 const req = new Request(`http://localhost:4000/api/programs/${prog.id}`, { method: 'PATCH', body: JSON.stringify({ orgMemberOnly: false }) });
                 const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(prog.id) as unknown as never);
                 expect(res.status).toBe(200);
                 const row = await prisma.program.findUnique({ where: { id: prog.id } });
                 expect(row?.orgMemberOnly).toBe(false);
                 expect(row?.publiclyVisible).toBe(false);
             } finally {
                 await prisma.program.delete({ where: { id: prog.id } });
             }
        });

        // Denied-household lockout. A denied
        // lead mentor keeps `user.id`, so the leadMentorId-match gate would still
        // pass — the denied check must reject before any mutation. No write occurs.
        it('blocks a denied lead mentor from editing their own program (401, no mutation)', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId, denied: true } });

             const before = await prisma.program.findUnique({ where: { id: publicProgramId } });

             const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                 method: 'PATCH',
                 body: JSON.stringify({ name: 'Denied Hack' })
             });
             const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
             expect(res.status).toBe(401);

             const after = await prisma.program.findUnique({ where: { id: publicProgramId } });
             expect(after?.name).toBe(before?.name);
             expect(after?.name).not.toBe('Denied Hack');
        });
    });

    // ── Validation guards (consolidated from the former publish/ and settings/ routes) ──
    describe('PATCH /api/programs/[id] — validation guards', () => {
        let noEventsProgramId: number;
        let finishedProgramId: number;
        let validPublishProgramId: number;
        let newLeadId: number;

        beforeAll(async () => {
            const newLead = await fixtureClient.person.create({
                data: { ...signedIn(), email: 'newlead-prog-id-api-test@example.com', name: 'New Lead', isDeclaredAdult: true, isHouseholdLead: true, household: { create: { name: "Test HH" } } }
            });
            newLeadId = newLead.id;

            const noEventsProgram = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), ...fixtureProgramName('No Events Prog ID API Test'), phase: 'PLANNING', startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), leadMentorId: leadId }
            });
            noEventsProgramId = noEventsProgram.id;

            const finishedProgram = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'),
                    ...fixtureProgramName('Finished Prog ID API Test'),
                    phase: 'FINISHED',
                    enrollmentStatus: 'CLOSED',
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    leadMentorId: leadId,
                    events: { create: { name: 'Finished Event', startAt: new Date(Date.now() + 86400000), endAt: new Date(Date.now() + 90000000) } }
                }
            });
            finishedProgramId = finishedProgram.id;

            const validPublishProgram = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'),
                    ...fixtureProgramName('Valid Publish Prog ID API Test'),
                    phase: 'PLANNING',
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    leadMentorId: leadId,
                    events: { create: { name: 'Valid Publish Event', startAt: new Date(Date.now() + 86400000), endAt: new Date(Date.now() + 90000000) } }
                }
            });
            validPublishProgramId = validPublishProgram.id;
        });

        afterAll(async () => {
            const ids = [noEventsProgramId, finishedProgramId, validPublishProgramId].filter(Boolean);
            await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: ids } } });
            await prisma.event.deleteMany({ where: { programId: { in: ids } } });
            await prisma.program.deleteMany({ where: { id: { in: ids } } });
            await prisma.auditLog.deleteMany({ where: { actorId: newLeadId } });
            await prisma.person.deleteMany({ where: { id: newLeadId } });
        });

        // ── Publish guards ──
        it('rejects publishing without scheduled events (400)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${noEventsProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ phase: 'UPCOMING', enrollmentStatus: 'OPEN' })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(noEventsProgramId) as unknown as never);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toBe('Cannot publish a program without any scheduled events');
        });

        it('rejects re-publishing a FINISHED program (409) and leaves phase unchanged', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${finishedProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ phase: 'UPCOMING' })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(finishedProgramId) as unknown as never);
            expect(res.status).toBe(409);
            const data = await res.json();
            expect(data.error).toMatch(/has ended/i);

            const after = await prisma.program.findUnique({ where: { id: finishedProgramId } });
            expect(after?.phase).toBe('FINISHED');
        });

        it('allows publishing a valid program (PLANNING → UPCOMING)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

            const req = new Request(`http://localhost:4000/api/programs/${validPublishProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ phase: 'UPCOMING', enrollmentStatus: 'OPEN' })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(validPublishProgramId) as unknown as never);
            expect(res.status).toBe(200);

            expect((await savedProgram(validPublishProgramId)).phase).toBe('UPCOMING');
            expect((await savedProgram(validPublishProgramId)).enrollmentStatus).toBe('OPEN');
        });

        // ── maxParticipants ──
        it('rejects a negative maxParticipants (400)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ maxParticipants: -5 })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
            expect(res.status).toBe(400);
        });

        it('rejects a zero maxParticipants (400)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ maxParticipants: 0 })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
            expect(res.status).toBe(400);
        });

        it('rejects shrinking maxParticipants below current enrollment', async () => {
            await fixtureClient.programParticipant.createMany({
                data: [
                    { programId: validPublishProgramId, personId: commonId, status: 'ACTIVE' },
                    { programId: validPublishProgramId, personId: adminId, status: 'PENDING' },
                ]
            });

            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${validPublishProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ maxParticipants: 1 })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(validPublishProgramId) as unknown as never);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toMatch(/current enrollment of 2/);
        });

        // ── Age range ──
        it('rejects minAge > maxAge (400)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ minAge: 30, maxAge: 10 })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
            expect(res.status).toBe(400);
        });

        // ── Date range ──
        it('rejects an inverted or invalid date range (400) and leaves dates unchanged', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            const before = await prisma.program.findUnique({ where: { id: publicProgramId } });

            for (const [body, error] of [
                [{ startAt: '2026-06-01', endAt: '2026-05-01' }, 'Start date must be on or before the end date'],
                // one-sided: stored startAt is 2026-01-01
                [{ endAt: '2025-12-31' }, 'Start date must be on or before the end date'],
                [{ startAt: 'not-a-date' }, 'Invalid start date'],
                [{ endAt: 20260101 }, 'Invalid end date'],
            ] as const) {
                const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                    method: 'PATCH',
                    body: JSON.stringify(body)
                });
                const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
                expect(res.status).toBe(400);
                expect((await res.json()).error).toBe(error);
            }

            const after = await prisma.program.findUnique({ where: { id: publicProgramId } });
            expect(after?.startAt).toEqual(before?.startAt);
            expect(after?.endAt).toEqual(before?.endAt);
        });

        it('accepts a same-day start and end', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            const req = new Request(`http://localhost:4000/api/programs/${noEventsProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ startAt: '2026-03-01', endAt: '2026-03-01' })
            });
            const restoreBoundary = await setMembershipYearBoundary();
            try {
                const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(noEventsProgramId) as unknown as never);
                expect(res.status).toBe(200);
                const row = await prisma.program.findUniqueOrThrow({ where: { id: noEventsProgramId } });
                expect(row.appliesToYear).toBe(2025);
            } finally {
                await restoreBoundary();
            }
        });

        // ── Enum / type validation ──
        it('rejects bad announceOnOpen / phase / enrollmentStatus with 400', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            for (const body of [
                { announceOnOpen: 'yes' },
                { phase: 'upcoming' },
                { enrollmentStatus: 'ajar' },
            ]) {
                const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                    method: 'PATCH',
                    body: JSON.stringify(body)
                });
                const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
                expect(res.status).toBe(400);
            }
        });

        // ── Lead mentor reassignment ──
        it('blocks the lead mentor from reassigning leadMentorId (403)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

            const req = new Request(`http://localhost:4000/api/programs/${publicProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ leadMentorId: newLeadId })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(publicProgramId) as unknown as never);
            expect(res.status).toBe(403);
            const data = await res.json();
            expect(data.error).toBe('Forbidden: Only the Board can reassign Program Leaders');
        });

        it('allows the Board to reassign leadMentorId', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isBoardMember: true } });

            const req = new Request(`http://localhost:4000/api/programs/${validPublishProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ leadMentorId: newLeadId })
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(validPublishProgramId) as unknown as never);
            expect(res.status).toBe(200);
            expect((await savedProgram(validPublishProgramId)).leadMentorId).toBe(newLeadId);
        });
    });

    // Dates that cross the membership-year boundary take their year from the Board.
    describe('PATCH /api/programs/[id] — membership year across the boundary', () => {
        let programId: number;
        let restoreBoundary: () => Promise<void> = async () => {};
        const patchAs = (user: Record<string, unknown>, body: Record<string, unknown>) => {
            (getServerSession as jest.Mock).mockResolvedValue({ user });
            return PATCH(
                new Request(`http://localhost:4000/api/programs/${programId}`, { method: 'PATCH', body: JSON.stringify(body) }) as unknown as import("next/server").NextRequest,
                createParams(programId) as unknown as never,
            );
        };
        const stored = () => prisma.program.findUniqueOrThrow({ where: { id: programId } });

        beforeEach(async () => {
            restoreBoundary = await setMembershipYearBoundary();
            programId = (await prisma.program.create({
                data: { appliesToYear: 2025, offSaleAt: new Date('2999-01-01'), startAt: new Date('2026-03-01'), endAt: new Date('2026-06-01'), ...fixtureProgramName('Year Boundary Prog ID API Test'), phase: 'PLANNING', leadMentorId: leadId },
            })).id;
        });

        afterEach(async () => {
            await prisma.program.delete({ where: { id: programId } });
            await restoreBoundary();
        });

        it('refuses the lead mentor re-dating the program across the boundary (403), leaving it unchanged', async () => {
            const res = await patchAs({ id: leadId }, { endAt: '2026-10-01' });
            expect(res.status).toBe(403);
            expect((await res.json()).error).toMatch(/Ask the Board to set it/);

            const row = await stored();
            expect(row.endAt.toISOString()).toBe('2026-06-01T00:00:00.000Z');
            expect(row.appliesToYear).toBe(2025);
        });

        it("keeps the Board's stated year through a later lead mentor save", async () => {
            const res = await patchAs({ id: adminId, isBoardMember: true }, { endAt: '2026-10-01', appliesToYear: 2026 });
            expect(res.status).toBe(200);
            expect((await stored()).appliesToYear).toBe(2026);

            const leadSave = await patchAs({ id: leadId }, { maxParticipants: 12, appliesToYear: 2026 });
            expect(leadSave.status).toBe(200);
            const row = await stored();
            expect(row.appliesToYear).toBe(2026);
            expect(row.maxParticipants).toBe(12);
        });
    });

    // Shopify is the source of truth for program capacity (product decision
    // 2026-07-06): a maxParticipants edit on a program with a Shopify variant
    // propagates as a relative inventory adjustment. Runs against the
    // CHECKIN_ENV=local mock (config.shopifyMockActive), same as
    // programSyncShopifyAPI.integration.test.ts, so no real Admin API calls happen.
    describe('PATCH /api/programs/[id] — Shopify capacity propagation', () => {
        let prevCheckinEnv: string | undefined;
        let cappedProgramId: number;
        let uncappedProgramId: number;

        beforeAll(async () => {
            prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';

            const capped = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    offSaleAt: new Date('2999-01-01'),
                    ...fixtureProgramName('Prog ID API Test Shopify Capacity'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    orgMemberPriceCents: 5000,
                    maxParticipants: 20,
                    shopifyVariantId: 'dev-mock-variant-capacity',
                },
            });
            cappedProgramId = capped.id;

            const uncapped = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    offSaleAt: new Date('2999-01-01'),
                    ...fixtureProgramName('Prog ID API Test Shopify Uncapped'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    orgMemberPriceCents: 5000,
                    maxParticipants: null,
                    shopifyVariantId: 'dev-mock-variant-uncapped',
                },
            });
            uncappedProgramId = uncapped.id;
        });

        afterAll(async () => {
            process.env.CHECKIN_ENV = prevCheckinEnv;
            await prisma.program.deleteMany({ where: { id: { in: [cappedProgramId, uncappedProgramId] } } });
        });

        it('returns 200 with no warning when the mock adjusts inventory for a maxParticipants change', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            // A cookie header is required: CHECKIN_ENV=local (for the Shopify mock) also
            // arms the keyless-kiosk fallback in authenticateRequest, which hijacks any
            // cookie-less request as `kiosk` -> 403 before the session/role gate runs.
            const req = new Request(`http://localhost:4000/api/programs/${cappedProgramId}`, {
                method: 'PATCH',
                headers: { cookie: 'session=test' },
                body: JSON.stringify({ maxParticipants: 25 }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(cappedProgramId) as unknown as never);
            expect(res.status).toBe(200);

            const data = await res.json();
            expect((await savedProgram(cappedProgramId)).maxParticipants).toBe(25);
            expect(data.warning).toBeUndefined();
        });

        it('returns 200 with a warning transitioning capped -> uncapped (inventory not auto-adjusted)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${cappedProgramId}`, {
                method: 'PATCH',
                headers: { cookie: 'session=test' },
                body: JSON.stringify({ maxParticipants: null }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(cappedProgramId) as unknown as never);
            expect(res.status).toBe(200);

            const data = await res.json();
            expect((await savedProgram(cappedProgramId)).maxParticipants).toBeNull();
            expect(data.warning).toMatch(/capped and uncapped/i);
            expect(data.warning).toMatch(/stop tracking inventory/);
            expect(data.warning).not.toMatch(/Sync to Shopify/i);
        });

        it('returns 200 with a warning transitioning uncapped -> capped (inventory not auto-adjusted)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${uncappedProgramId}`, {
                method: 'PATCH',
                headers: { cookie: 'session=test' },
                body: JSON.stringify({ maxParticipants: 30 }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(uncappedProgramId) as unknown as never);
            expect(res.status).toBe(200);

            const data = await res.json();
            expect((await savedProgram(uncappedProgramId)).maxParticipants).toBe(30);
            expect(data.warning).toMatch(/capped and uncapped/i);
            expect(data.warning).toMatch(/set the stock to the cap less the places already taken/);
            expect(data.warning).not.toMatch(/Sync to Shopify/i);
        });

        it('does not push a capacity change to Shopify once the sale has ended', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            const ended = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    ...fixtureProgramName('Prog ID API Test Shopify Sale Ended'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    orgMemberPriceCents: 5000,
                    maxParticipants: 20,
                    shopifyVariantId: 'dev-mock-variant-sale-ended',
                },
            });
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            try {
                const req = new Request(`http://localhost:4000/api/programs/${ended.id}`, {
                    method: 'PATCH',
                    headers: { cookie: 'session=test' },
                    body: JSON.stringify({ maxParticipants: 25 }),
                });
                const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(ended.id) as unknown as never);
                expect(res.status).toBe(200);
                expect((await savedProgram(ended.id)).maxParticipants).toBe(25);
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory'));
            } finally {
                logSpy.mockRestore();
                await prisma.program.delete({ where: { id: ended.id } });
            }
        });

        it('still pushes a capacity cut to Shopify after the sale has ended', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            const ended = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    ...fixtureProgramName('Prog ID API Test Shopify Sale Ended Cut'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    orgMemberPriceCents: 5000,
                    maxParticipants: 20,
                    shopifyVariantId: 'dev-mock-variant-sale-ended-cut',
                },
            });
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            try {
                const res = await PATCH(
                    new Request(`http://localhost:4000/api/programs/${ended.id}`, { method: 'PATCH', headers: { cookie: 'session=test' }, body: JSON.stringify({ maxParticipants: 15 }) }) as unknown as import("next/server").NextRequest,
                    createParams(ended.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                expect((await res.json()).warning).toBeUndefined();
                expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory by -5 for variant: dev-mock-variant-sale-ended-cut'));
            } finally {
                logSpy.mockRestore();
                await prisma.program.delete({ where: { id: ended.id } });
            }
        });

        it('does not re-list a hidden public product when the board reopens the sale', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isBoardMember: true } });
            const ended = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2099-12-31'),
                    ...fixtureProgramName('Prog ID API Test Sale Ended Hidden'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    shopifyProductId: 'dev-mock-product-hidden',
                    claimantShopifyVariantId: 'dev-mock-claimant-hidden',
                    saleEndedAt: new Date(),
                    productHiddenAt: new Date(),
                },
            });
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            try {
                const res = await PATCH(
                    new Request(`http://localhost:4000/api/programs/${ended.id}`, { method: 'PATCH', headers: { cookie: 'session=test' }, body: JSON.stringify({ offSaleAt: '2999-01-01' }) }) as unknown as import("next/server").NextRequest,
                    createParams(ended.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                expect((await res.json()).notice).toMatch(/stays hidden: re-list it in Shopify by hand/);
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('dev-mock-product-hidden'));
                const row = await prisma.program.findUniqueOrThrow({ where: { id: ended.id } });
                expect(row.saleEndedAt).toBeNull();
                expect(row.productHiddenAt).toBeNull();
            } finally {
                logSpy.mockRestore();
                await prisma.program.delete({ where: { id: ended.id } });
            }
        });

        it('moving only the start date later leaves an ended sale ended', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            // Ended by its date (off-sale date null = the start date), before the sweep stamped it.
            const ended = await prisma.program.create({
                data: {
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2099-12-31'),
                    appliesToYear: 2098,
                    ...fixtureProgramName('Prog ID API Test Sale Ended Start Move'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    enrollmentStatus: 'CLOSED',
                },
            });
            const restoreBoundary = await setMembershipYearBoundary();
            try {
                const res = await PATCH(
                    new Request(`http://localhost:4000/api/programs/${ended.id}`, { method: 'PATCH', headers: { cookie: 'session=test' }, body: JSON.stringify({ startAt: '2099-01-01', enrollmentStatus: 'OPEN' }) }) as unknown as import("next/server").NextRequest,
                    createParams(ended.id) as unknown as never,
                );
                expect(res.status).toBe(409);

                const moved = await PATCH(
                    new Request(`http://localhost:4000/api/programs/${ended.id}`, { method: 'PATCH', headers: { cookie: 'session=test' }, body: JSON.stringify({ startAt: '2099-01-01' }) }) as unknown as import("next/server").NextRequest,
                    createParams(ended.id) as unknown as never,
                );
                expect(moved.status).toBe(200);
                const row = await prisma.program.findUniqueOrThrow({ where: { id: ended.id } });
                expect(row.startAt.toISOString()).toBe('2099-01-01T00:00:00.000Z');
                expect(row.offSaleAt?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
            } finally {
                await restoreBoundary();
                await prisma.program.delete({ where: { id: ended.id } });
            }
        });

        it('refuses to reopen enrollment after the sale ended unless the off-sale date moves later', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isBoardMember: true } });
            const ended = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2099-12-31'),
                    ...fixtureProgramName('Prog ID API Test Sale Ended Reopen'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    enrollmentStatus: 'CLOSED',
                    saleEndedAt: new Date(),
                },
            });
            const patch = (body: object) => PATCH(
                new Request(`http://localhost:4000/api/programs/${ended.id}`, { method: 'PATCH', headers: { cookie: 'session=test' }, body: JSON.stringify(body) }) as unknown as import("next/server").NextRequest,
                createParams(ended.id) as unknown as never,
            );
            try {
                const refused = await patch({ enrollmentStatus: 'OPEN' });
                expect(refused.status).toBe(409);
                expect((await refused.json()).error).toMatch(/move the off-sale date later/i);

                const reopened = await patch({ enrollmentStatus: 'OPEN', offSaleAt: '2999-01-01' });
                expect(reopened.status).toBe(200);
                const row = await prisma.program.findUniqueOrThrow({ where: { id: ended.id } });
                expect(row.enrollmentStatus).toBe('OPEN');
                expect(row.saleEndedAt).toBeNull();
            } finally {
                await prisma.program.delete({ where: { id: ended.id } });
            }
        });

        it('refuses a sysadmin who is not on the board: the off-sale date and reopening a sale are the board\'s', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            const ended = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2099-12-31'),
                    ...fixtureProgramName('Prog ID API Test Sale Ended Sysadmin'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    enrollmentStatus: 'CLOSED',
                    saleEndedAt: new Date(),
                },
            });
            try {
                const res = await PATCH(
                    new Request(`http://localhost:4000/api/programs/${ended.id}`, { method: 'PATCH', headers: { cookie: 'session=test' }, body: JSON.stringify({ enrollmentStatus: 'OPEN', offSaleAt: '2999-01-01' }) }) as unknown as import("next/server").NextRequest,
                    createParams(ended.id) as unknown as never,
                );
                expect(res.status).toBe(403);
                expect((await res.json()).error).toBe('Forbidden: Only the board can change the off-sale date');
                const row = await prisma.program.findUniqueOrThrow({ where: { id: ended.id } });
                expect(row.saleEndedAt).not.toBeNull();
                expect(row.enrollmentStatus).toBe('CLOSED');
            } finally {
                await prisma.program.delete({ where: { id: ended.id } });
            }
        });

        it('on reopening an ended sale, sets the absolute Shopify stock (capacity minus active and held seats)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isBoardMember: true } });
            const ended = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2099-12-31'),
                    ...fixtureProgramName('Prog ID API Test Sale Ended Restock'),
                    phase: 'RUNNING',
                    leadMentorId: leadId,
                    orgMemberPriceCents: 5000,
                    maxParticipants: 20,
                    shopifyVariantId: 'dev-mock-variant-sale-reopen',
                    saleEndedAt: new Date(),
                },
            });
            const people = await Promise.all(['active', 'held', 'unpaid'].map((k) => fixtureClient.person.create({
                data: { name: `Reopen ${k}`, email: `reopen-${k}-${ended.id}@example.com`, isHouseholdLead: true, household: { create: { name: 'Reopen HH' } } },
            })));
            await fixtureClient.programParticipant.createMany({
                data: [
                    { programId: ended.id, personId: people[0].id, status: 'ACTIVE' },
                    { programId: ended.id, personId: people[1].id, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', inventoryHeldAt: new Date() },
                    { programId: ended.id, personId: people[2].id, status: 'PENDING' },
                ],
            });
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            try {
                const res = await PATCH(
                    new Request(`http://localhost:4000/api/programs/${ended.id}`, { method: 'PATCH', headers: { cookie: 'session=test' }, body: JSON.stringify({ offSaleAt: '2999-01-01' }) }) as unknown as import("next/server").NextRequest,
                    createParams(ended.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                expect((await res.json()).warning).toBeUndefined();
                expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/\(mock\) Adjusted available for .*dev-mock-variant-sale-reopen: 0 -> 18 /));
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory'));
            } finally {
                logSpy.mockRestore();
                await fixtureClient.programParticipant.deleteMany({ where: { programId: ended.id } });
                await prisma.program.delete({ where: { id: ended.id } });
                const hh = people.map((p) => p.householdId);
                await prisma.person.deleteMany({ where: { id: { in: people.map((p) => p.id) } } });
                await prisma.household.deleteMany({ where: { id: { in: hh } } });
            }
        });
    });

    // ── Variant⟺price invariant ───────────────────────────────────────────
    // The capacity/oversell math assumes a program has a Shopify variant iff it
    // has a price on some tier. PATCH accepts raw shopifyVariantId/orgMemberPrice/
    // nonOrgMemberPrice with no cross-check — these pin the guard that rejects both
    // illegal EFFECTIVE (post-patch) states, in either direction.
    describe('PATCH /api/programs/[id] — variant<->price invariant guard', () => {
        let freeProgramId: number; // no price, no variant
        let pricedNoVariantProgramId: number; // priced, no variant
        let pricedWithVariantProgramId: number; // priced + variant (the legal wired state)

        beforeAll(async () => {
            const freeProgram = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), ...fixtureProgramName('Free Prog ID API Test'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), leadMentorId: leadId },
            });
            freeProgramId = freeProgram.id;

            const pricedNoVariant = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'), ...fixtureProgramName('Priced No Variant Prog ID API Test'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), leadMentorId: leadId, orgMemberPriceCents: 2500 },
            });
            pricedNoVariantProgramId = pricedNoVariant.id;

            const pricedWithVariant = await prisma.program.create({
                data: { appliesToYear: 2026, offSaleAt: new Date('2999-01-01'),
                    ...fixtureProgramName('Priced With Variant Prog ID API Test'),
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    leadMentorId: leadId,
                    orgMemberPriceCents: 2500,
                    nonOrgMemberPriceCents: 3500,
                    shopifyVariantId: 'dev-mock-variant-invariant-guard',
                },
            });
            pricedWithVariantProgramId = pricedWithVariant.id;
        });

        afterAll(async () => {
            const ids = [freeProgramId, pricedNoVariantProgramId, pricedWithVariantProgramId].filter(Boolean);
            await prisma.program.deleteMany({ where: { id: { in: ids } } });
        });

        // ── Illegal direction 1: wiring a variant onto a price-null program ──
        it('rejects wiring a variant onto a program with no price on either tier (400)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ shopifyVariantId: 'shopify-raw-variant-abc' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toBe('A program cannot have a Shopify variant without a price on at least one tier');

            const after = await prisma.program.findUnique({ where: { id: freeProgramId } });
            expect(after?.shopifyVariantId).toBeNull();
        });

        it('rejects wiring a variant in the same request that nulls out the only price (400)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${pricedNoVariantProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ shopifyVariantId: 'shopify-raw-variant-def', orgMemberPrice: '' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(pricedNoVariantProgramId) as unknown as never);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toBe('A program cannot have a Shopify variant without a price on at least one tier');
        });

        // ── Clearing the last price makes the program free, so it drops the variant ──
        it.each([
            ['both prices', { orgMemberPriceCents: 2500, nonOrgMemberPriceCents: 3500 }, { orgMemberPrice: '', nonOrgMemberPrice: '' }],
            ['the only price set', { orgMemberPriceCents: 2500, nonOrgMemberPriceCents: null }, { orgMemberPrice: '' }],
        ])('drops the variant when a save clears %s', async (_label, stored, body) => {
            await prisma.program.update({ where: { id: pricedWithVariantProgramId }, data: stored });
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${pricedWithVariantProgramId}`, { method: 'PATCH', body: JSON.stringify(body) });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(pricedWithVariantProgramId) as unknown as never);
            expect(res.status).toBe(200);
            expect(await savedProgram(pricedWithVariantProgramId)).toMatchObject({ orgMemberPriceCents: null, nonOrgMemberPriceCents: null, shopifyVariantId: null });

            // Restore the wired state for the tests below that depend on this fixture.
            await prisma.program.update({
                where: { id: pricedWithVariantProgramId },
                data: { orgMemberPriceCents: 2500, nonOrgMemberPriceCents: 3500, shopifyVariantId: 'dev-mock-variant-invariant-guard' },
            });
        });

        // ── Legal transitions ──
        it('allows wiring a price and a variant together in the same request', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ orgMemberPrice: '10', shopifyVariantId: 'shopify-raw-variant-ghi' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
            expect(res.status).toBe(200);

            expect((await savedProgram(freeProgramId)).orgMemberPriceCents).toBe(1000);
            expect((await savedProgram(freeProgramId)).shopifyVariantId).toBe('shopify-raw-variant-ghi');
        });

        it('allows clearing both prices and the variant together in the same request', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ orgMemberPrice: '', shopifyVariantId: '' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
            expect(res.status).toBe(200);

            expect((await savedProgram(freeProgramId)).orgMemberPriceCents).toBeNull();
            expect((await savedProgram(freeProgramId)).shopifyVariantId).toBeNull();
        });

        it('allows nulling one priced tier when the other tier still covers the variant (effective state stays legal)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/programs/${pricedWithVariantProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ nonOrgMemberPrice: '' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(pricedWithVariantProgramId) as unknown as never);
            expect(res.status).toBe(200);

            expect((await savedProgram(pricedWithVariantProgramId)).orgMemberPriceCents).toBe(2500);
            expect((await savedProgram(pricedWithVariantProgramId)).nonOrgMemberPriceCents).toBeNull();

            // Restore for isolation from other tests in this block.
            await prisma.program.update({ where: { id: pricedWithVariantProgramId }, data: { nonOrgMemberPriceCents: 3500 } });
        });

        // ── Price edits are board/sysadmin-only ──
        it('blocks a lead mentor from changing a price (403, no mutation)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

            const req = new Request(`http://localhost:4000/api/programs/${pricedWithVariantProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ orgMemberPrice: '0', nonOrgMemberPrice: '0' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(pricedWithVariantProgramId) as unknown as never);
            expect(res.status).toBe(403);
            expect((await res.json()).error).toBe('Forbidden: Only administrators can change program prices');

            const persisted = await prisma.program.findUniqueOrThrow({ where: { id: pricedWithVariantProgramId } });
            expect(persisted.orgMemberPriceCents).toBe(2500);
            expect(persisted.nonOrgMemberPriceCents).toBe(3500);
        });

        it('allows a lead mentor save that echoes the unchanged prices', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

            const req = new Request(`http://localhost:4000/api/programs/${pricedWithVariantProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ orgMemberPrice: '25', nonOrgMemberPrice: '35', name: 'Priced With Variant Prog ID API Test' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(pricedWithVariantProgramId) as unknown as never);
            expect(res.status).toBe(200);
        });

        it('allows a board member to change a price', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId, isBoardMember: true } });

            const req = new Request(`http://localhost:4000/api/programs/${pricedWithVariantProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ orgMemberPrice: '20' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(pricedWithVariantProgramId) as unknown as never);
            expect(res.status).toBe(200);
            expect((await savedProgram(pricedWithVariantProgramId)).orgMemberPriceCents).toBe(2000);

            await prisma.program.update({ where: { id: pricedWithVariantProgramId }, data: { orgMemberPriceCents: 2500 } });
        });

        it('allows an unrelated field edit that leaves the effective price/variant state untouched', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

            const req = new Request(`http://localhost:4000/api/programs/${pricedWithVariantProgramId}`, {
                method: 'PATCH',
                body: JSON.stringify({ maxParticipants: 12 }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(pricedWithVariantProgramId) as unknown as never);
            expect(res.status).toBe(200);

            expect((await savedProgram(pricedWithVariantProgramId)).maxParticipants).toBe(12);
            expect((await savedProgram(pricedWithVariantProgramId)).shopifyVariantId).toBe('dev-mock-variant-invariant-guard');
        });

        // A non-privileged caller's shopifyVariantId in the body is ignored entirely
        // (existing sysadmin/board gate), so it can't be used to smuggle an effective
        // variant into the guard's computation on behalf of a lead mentor.
        it('ignores a lead mentor-supplied shopifyVariantId for the effective-state computation (ungated field stays inert)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

            const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}`, {
                method: 'PATCH',
                // freeProgramId has no price at this point (reset by the earlier "clear both" test);
                // a lead mentor can't set shopifyVariantId, so this must NOT 400.
                body: JSON.stringify({ shopifyVariantId: 'sneaky-variant', name: 'Free Prog ID API Test Renamed' }),
            });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
            expect(res.status).toBe(200);

            expect((await savedProgram(freeProgramId)).shopifyVariantId).toBeNull();
        });
    });

    // Payment status (status: PENDING = not paid yet, ACTIVE = paid): staff see
    // every row's; an adult household lead sees their own household's; nobody
    // else — not a youth, not a lead of unknown age, not a non-lead member, not
    // another family — receives it.
    describe('payment status visibility', () => {
        let programId: number;
        let leadAId: number, kidAId: number, kidA2Id: number, leadBId: number, kidBId: number;
        let householdAId: number;

        const getAs = async (user: Record<string, unknown>) => {
            (getServerSession as jest.Mock).mockResolvedValue({ user });
            const req = new Request(`http://localhost:4000/api/programs/${programId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(programId) as unknown as never);
            expect(res.status).toBe(200);
            return (await res.json()).participants as { personId: number; status?: string; pendingSince?: string }[];
        };
        const statusOf = (rows: { personId: number; status?: string }[], id: number) => rows.find(r => r.personId === id)?.status;

        beforeAll(async () => {
            const hhA = await prisma.household.create({ data: { name: 'Pay HH A' } });
            const hhB = await prisma.household.create({ data: { name: 'Pay HH B' } });
            householdAId = hhA.id;
            const mk = (email: string, householdId: number, isHouseholdLead = false) =>
                fixtureClient.person.create({ data: { email: `${email}-prog-id-api-test@example.com`, name: email, householdId, isHouseholdLead, isDeclaredAdult: isHouseholdLead } });
            leadAId = (await mk('pay-lead-a', hhA.id, true)).id;
            kidAId = (await mk('pay-kid-a', hhA.id)).id;
            kidA2Id = (await mk('pay-kid-a2', hhA.id)).id;
            leadBId = (await mk('pay-lead-b', hhB.id, true)).id;
            kidBId = (await mk('pay-kid-b', hhB.id)).id;
            programId = (await prisma.program.create({
                data: { appliesToYear: 2026, ...fixtureProgramName('Pay Status Prog ID API Test'), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), phase: 'RUNNING', leadMentorId: leadId },
            })).id;
            await fixtureClient.programParticipant.createMany({
                data: [
                    { programId, personId: kidAId, status: 'PENDING' },
                    { programId, personId: kidA2Id, status: 'ACTIVE' },
                    { programId, personId: kidBId, status: 'PENDING' },
                ],
            });
        });

        afterAll(async () => {
            const ids = [leadAId, kidAId, kidA2Id, leadBId, kidBId];
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.program.deleteMany({ where: { id: programId } });
            const hh = await prisma.person.findMany({ where: { id: { in: ids } }, select: { householdId: true } });
            await prisma.person.deleteMany({ where: { id: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: hh.map(h => h.householdId) } } });
        });

        it("a household lead sees their own children's status and not another family's", async () => {
            const rows = await getAs({ id: leadAId, householdId: householdAId, householdLead: true, ageBand: 'adult' });
            expect(statusOf(rows, kidAId)).toBe('PENDING');
            expect(statusOf(rows, kidA2Id)).toBe('ACTIVE');
            expect(rows.some(r => r.personId === kidBId)).toBe(true);
            expect(statusOf(rows, kidBId)).toBeUndefined();
        });

        it("another family's lead receives only their own household's status", async () => {
            const hhB = (await prisma.person.findUniqueOrThrow({ where: { id: leadBId }, select: { householdId: true } })).householdId;
            const rows = await getAs({ id: leadBId, householdId: hhB, householdLead: true, ageBand: 'adult' });
            expect(statusOf(rows, kidBId)).toBe('PENDING');
            expect(rows.filter(r => r.personId !== kidBId).every(r => r.status === undefined && r.pendingSince === undefined)).toBe(true);
        });

        it("a youth receives no status, their own or anyone's", async () => {
            const rows = await getAs({ id: kidAId, householdId: householdAId, householdLead: false, ageBand: 'youth' });
            expect(rows.length).toBe(3);
            expect(rows.every(r => r.status === undefined && r.pendingSince === undefined)).toBe(true);
        });

        it('a household lead of unknown age receives no status', async () => {
            await prisma.person.update({ where: { id: leadAId }, data: { isDeclaredAdult: false } });
            try {
                const rows = await getAs({ id: leadAId, householdId: householdAId, householdLead: true, ageBand: 'unknown' });
                expect(rows.every(r => r.status === undefined && r.pendingSince === undefined)).toBe(true);
            } finally {
                await prisma.person.update({ where: { id: leadAId }, data: { isDeclaredAdult: true } });
            }
        });

        describe('an adult member who is not a lead', () => {
            const signedInAs = () => ({ id: kidA2Id, householdId: householdAId, householdLead: false, ageBand: 'adult' });
            const ownPlace = (data: { status?: 'PENDING' | 'ACTIVE'; feeHelpRequest?: 'NONE' | 'OPEN' }) =>
                fixtureClient.programParticipant.update({ where: { programId_personId: { programId, personId: kidA2Id } }, data });
            const setAge = (data: { isDeclaredAdult: boolean; ageToCome: 'ADULT' | null }) => prisma.person.update({ where: { id: kidA2Id }, data });
            const memberTodos = async () => (await todoCounts({ ...signedInAs(), isSysadmin: false, isBoardMember: false } as unknown as AuthenticatedUser)).member;

            beforeAll(async () => { await ownPlace({ status: 'PENDING' }); });
            afterAll(async () => {
                await setAge({ isDeclaredAdult: false, ageToCome: null });
                await ownPlace({ status: 'ACTIVE', feeHelpRequest: 'NONE' });
            });

            it.each([
                ['over 25', { isDeclaredAdult: true, ageToCome: null }],
                ['whose exact age is to come', { isDeclaredAdult: false, ageToCome: 'ADULT' as const }],
            ])("receives their own status and no other member's: %s", async (_who, age) => {
                await setAge(age);
                const rows = await getAs(signedInAs());
                expect(statusOf(rows, kidA2Id)).toBe('PENDING');
                expect(rows.filter(r => r.personId !== kidA2Id).every(r => r.status === undefined)).toBe(true);
                expect(rows.every(r => r.pendingSince === undefined)).toBe(true);

                const mine = await getMine(new Request('http://localhost:4000/api/programs/mine') as unknown as import("next/server").NextRequest, {} as never);
                const [own] = ((await mine.json()) as { programId: number; status?: string }[]).filter(r => r.programId === programId);
                expect(own.status).toBe('PENDING');
                expect(own).not.toHaveProperty('isPaymentPlanRequested');
            });

            it('is asked to finish enrolling only for a place they may pay for', async () => {
                await setAge({ isDeclaredAdult: true, ageToCome: null });
                expect((await memberTodos()).programs.map(t => t.key)).toEqual([`program-${programId}`]);
                await setAge({ isDeclaredAdult: false, ageToCome: 'ADULT' });
                expect((await memberTodos()).programs).toEqual([]);
            });

            it('is told nothing of an open request for fee help', async () => {
                await setAge({ isDeclaredAdult: true, ageToCome: null });
                await ownPlace({ feeHelpRequest: 'OPEN' });
                expect(await memberTodos()).toMatchObject({ programs: [], programsAwaitingFinance: 0 });
            });
        });

        it("the program lead mentor still sees every row's status", async () => {
            const rows = await getAs({ id: leadId });
            expect(statusOf(rows, kidAId)).toBe('PENDING');
            expect(statusOf(rows, kidBId)).toBe('PENDING');
        });

        it('/api/programs/mine gives the lead status and a youth none', async () => {
            const mine = async (user: Record<string, unknown>) => {
                (getServerSession as jest.Mock).mockResolvedValue({ user });
                const res = await getMine(new Request('http://localhost:4000/api/programs/mine') as unknown as import("next/server").NextRequest, {} as never);
                expect(res.status).toBe(200);
                return (await res.json()) as { personId: number; programId: number; status?: string; isPaymentPlanRequested?: boolean }[];
            };
            const leadRows = (await mine({ id: leadAId, householdId: householdAId, householdLead: true, ageBand: 'adult' })).filter(r => r.programId === programId);
            expect(leadRows.find(r => r.personId === kidAId)).toMatchObject({ status: 'PENDING', isPaymentPlanRequested: false });
            expect(leadRows.every(r => !('feeHelpRequest' in r))).toBe(true);

            const youthRows = (await mine({ id: kidAId, householdId: householdAId, householdLead: false, ageBand: 'youth' })).filter(r => r.programId === programId);
            expect(youthRows).toHaveLength(1);
            expect(youthRows[0]).not.toHaveProperty('status');
            expect(youthRows[0]).not.toHaveProperty('isPaymentPlanRequested');
        });
    });

    // The roster shows each participant's age at the program's start, never the date of birth.
    describe('GET /api/programs/[id] — roster ages', () => {
        let hhId: number;
        let kidId: number;
        let unknownId: number;
        let programId: number;

        beforeAll(async () => {
            hhId = await householdWithLead(fixtureClient, { name: 'Roster Age HH' });
            // Turns 12 the day after the 2026-03-01 start.
            kidId = (await fixtureClient.person.create({ data: { email: 'rosterage-kid-prog-id-api-test@example.com', name: 'Age Kid', householdId: hhId, dateOfBirth: new Date(Date.UTC(2014, 2, 2)) } })).id;
            unknownId = (await fixtureClient.person.create({ data: { email: 'rosterage-unknown-prog-id-api-test@example.com', name: 'Unknown Age Kid', householdId: hhId } })).id;
            programId = (await prisma.program.create({
                data: { appliesToYear: 2026, ...fixtureProgramName('Roster Age Prog ID API Test'), startAt: new Date('2026-03-01'), endAt: new Date('2026-08-31'), phase: 'UPCOMING', leadMentorId: leadId },
            })).id;
            await fixtureClient.programParticipant.createMany({
                data: [
                    { programId, personId: kidId, status: 'ACTIVE' },
                    { programId, personId: unknownId, status: 'ACTIVE' },
                ],
            });
        });

        afterAll(async () => {
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.program.deleteMany({ where: { id: programId } });
            await prisma.person.deleteMany({ where: { householdId: hhId } });
            await prisma.household.deleteMany({ where: { id: hhId } });
        });

        const read = async (user: Record<string, unknown>) => {
            (getServerSession as jest.Mock).mockResolvedValue({ user });
            const req = new Request(`http://localhost:4000/api/programs/${programId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(programId) as unknown as never);
            expect(res.status).toBe(200);
            return res.json();
        };

        it.each([
            ['the lead', () => ({ id: leadId })],
            ['the Board', () => ({ id: adminId, isBoardMember: true })],
        ])('%s sees each age at the start and no date of birth', async (_who, user) => {
            const data = await read(user());
            const ageOf = (id: number) => data.participants.find((p: { personId: number }) => p.personId === id).age;
            expect(ageOf(kidId)).toBe(11);
            expect(ageOf(unknownId)).toBeNull();
            expect(JSON.stringify(data)).not.toContain('dateOfBirth');
            expect(data).not.toHaveProperty('ProgramRosterAge');
        });
    });

    describe('GET /api/programs/[id] — roster emergency contacts', () => {
        const FLAGGED_NAME = 'Flagged Contact Canary';
        let hhId: number;
        let kidId: number;
        let parentInHhId: number;
        let validContactId: number;
        let programId: number;

        beforeAll(async () => {
            hhId = (await prisma.household.create({ data: { name: 'Roster Contact HH' } })).id;
            parentInHhId = (await fixtureClient.person.create({ data: { email: 'rostercontact-parent-prog-id-api-test@example.com', name: FLAGGED_NAME, householdId: hhId, isHouseholdLead: true, isDeclaredAdult: true } })).id;
            kidId = (await fixtureClient.person.create({ data: { email: 'rostercontact-kid-prog-id-api-test@example.com', name: 'Contact Kid', householdId: hhId, dateOfBirth: new Date(Date.UTC(2015, 0, 1)) } })).id;
            validContactId = (await prisma.emergencyContact.create({
                data: { householdId: hhId, name: 'Valid Contact', phone: '555-0301', phoneDigits: '5550301', priority: 1 },
            })).id;
            await prisma.emergencyContact.create({
                data: { householdId: hhId, name: FLAGGED_NAME, phone: '555-0302', phoneDigits: '5550302', priority: 0, conflictParticipantId: parentInHhId, conflictedAt: new Date() },
            });
            programId = (await prisma.program.create({
                data: { appliesToYear: 2026, ...fixtureProgramName('Roster Contact Prog ID API Test'), startAt: new Date('2026-03-01'), endAt: new Date('2026-08-31'), phase: 'UPCOMING', leadMentorId: leadId },
            })).id;
            await fixtureClient.programParticipant.create({ data: { programId, personId: kidId, status: 'ACTIVE' } });
        });

        afterAll(async () => {
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.program.deleteMany({ where: { id: programId } });
            await prisma.person.deleteMany({ where: { id: { in: [kidId, parentInHhId] } } });
            await prisma.household.deleteMany({ where: { id: hhId } });
        });

        it('gives the lead mentor only the household contact that does not match a member', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });
            const req = new Request(`http://localhost:4000/api/programs/${programId}`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest, createParams(programId) as unknown as never);
            expect(res.status).toBe(200);
            const data = await res.json();

            const kid = data.participants.find((p: { personId: number }) => p.personId === kidId);
            const contacts: Array<{ id: number; name: string }> = kid.person.household.emergencyContacts;
            expect(contacts.map((c) => c.id)).toEqual([validContactId]);
            expect(contacts[0].name).toBe('Valid Contact');
            expect(contacts.map((c) => c.name)).not.toContain(FLAGGED_NAME);
        });
    });

    // A start-date or age-bound edit flags, for the Board, enrolled people who fitted
    // before and no longer do. Enrollments are never changed.
    describe('PATCH /api/programs/[id] — age re-check on date/age edits', () => {
        let programId: number;
        let kid10Id: number, kid15Id: number, hhId: number;
        const emailSpy = enqueueToList as jest.Mock;

        const patch = async (body: Record<string, unknown>) => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            const req = new Request(`http://localhost:4000/api/programs/${programId}`, { method: 'PATCH', body: JSON.stringify(body) });
            const res = await PATCH(req as unknown as import("next/server").NextRequest, createParams(programId) as unknown as never);
            expect(res.status).toBe(200);
        };
        const flaggedHtml = () => emailSpy.mock.calls.map(c => String(c[3].people)).join('\n');

        beforeAll(async () => {
            hhId = await householdWithLead(fixtureClient, { name: 'Age HH' });
            // Ages at the 2026-06-15 start: 10 and 15.
            kid10Id = (await fixtureClient.person.create({ data: { email: 'age10-prog-id-api-test@example.com', name: 'Ten Year Canary', householdId: hhId, dateOfBirth: new Date(Date.UTC(2016, 0, 1)) } })).id;
            kid15Id = (await fixtureClient.person.create({ data: { email: 'age15-prog-id-api-test@example.com', name: 'Fifteen Year Canary', householdId: hhId, dateOfBirth: new Date(Date.UTC(2011, 0, 1)) } })).id;
            programId = (await prisma.program.create({
                data: { appliesToYear: 2026, ...fixtureProgramName('Age Recheck Prog ID API Test'), startAt: new Date('2026-06-15'), endAt: new Date('2026-08-31'), phase: 'UPCOMING', leadMentorId: leadId },
            })).id;
            await fixtureClient.programParticipant.createMany({
                data: [
                    { programId, personId: kid10Id, status: 'ACTIVE' },
                    { programId, personId: kid15Id, status: 'PENDING' },
                ],
            });
        });

        beforeEach(() => emailSpy.mockClear());

        afterAll(async () => {
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.program.deleteMany({ where: { id: programId } });
            await prisma.person.deleteMany({ where: { householdId: hhId } });
            await prisma.household.deleteMany({ where: { id: hhId } });
        });

        it('sends nothing when neither dates nor ages change', async () => {
            await patch({ name: 'Age Recheck Prog ID API Test' });
            expect(emailSpy).not.toHaveBeenCalled();
        });

        it('raising minAge flags the child who no longer fits, once, and keeps both enrollments', async () => {
            await patch({ minAge: 12 });
            expect(emailSpy).toHaveBeenCalledTimes(1);
            expect(flaggedHtml()).toContain('Ten Year Canary');
            expect(flaggedHtml()).not.toContain('Fifteen Year Canary');

            const statuses = await prisma.programParticipant.findMany({ where: { programId }, select: { personId: true, status: true } });
            expect(statuses).toEqual(expect.arrayContaining([
                { personId: kid10Id, status: 'ACTIVE' },
                { personId: kid15Id, status: 'PENDING' },
            ]));
            expect(statuses).toHaveLength(2);
        });

        it('a later edit names only newly out-of-range children', async () => {
            // Moving the start two years later makes the 15-year-old 17.
            const restoreBoundary = await setMembershipYearBoundary();
            try {
                await patch({ maxAge: 16, startAt: '2028-06-15', endAt: '2028-08-31' });
            } finally {
                await restoreBoundary();
            }
            expect(emailSpy).toHaveBeenCalledTimes(1);
            expect(flaggedHtml()).toContain('Fifteen Year Canary');
            expect(flaggedHtml()).not.toContain('Ten Year Canary');
        });

        it('widening the bounds flags nobody', async () => {
            await patch({ minAge: null, maxAge: null });
            expect(emailSpy).not.toHaveBeenCalled();
        });
    });
});
