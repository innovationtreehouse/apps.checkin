/**
 * @jest-environment node
 */
/**
 * Integration Tests for Program Participants API
 * Tests POST and DELETE /api/programs/[id]/participants for enrollments
 */

import { POST, DELETE } from '@/app/api/programs/[id]/participants/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deleteAndReleaseHold } from '@/lib/program/capacity';
import { checkoutVariantId } from '@/lib/programs/variants';
import { getServerSession } from 'next-auth/next';
import { WITH_EMERGENCY_CONTACT } from '@/test-helpers/emergencyContact';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { spendFixtureSeat } from '@/test-helpers/programOrderSeat';
import { createFixtureLeader, deleteFixtureLeader } from '@/test-helpers/programLeader';
import { applicationTracks } from '@/test-helpers/applicationTracks';
// Mock NextAuth
jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));
// Mock Notifications
jest.mock('@/lib/notifications', () => ({
    sendNotification: jest.fn()
}));

let programLeaderId: number;
beforeAll(async () => { programLeaderId = await createFixtureLeader(fixtureClient, 'Partic API Program Leader'); });
afterAll(() => deleteFixtureLeader(fixtureClient, programLeaderId));

describe('Program Participants API Integration Tests', () => {
    let adminId: number;
    let leadId: number;
    let commonId: number;
    let otherId: number;
    let otherGuardianId: number;
    let boardId: number;   // board member who leads a household
    let depId: number;     // dependent (25yo) in the board member's household
    let youthDepId: number; // youth dependent in the same household
    let boardNonLeadId: number; // board member in that household who is NOT its lead
    let dep2Id: number;    // second dependent (25yo) in the same household
    let memberId: number;  // person in a household with an ACTIVE OrgMembership
    let memberHouseholdId: number;
    let boardRemoverId: number; // Board member (flag in the DB) outside every test household

    let standardProgramId: number;
    let freeProgramId: number;
    let fullProgramId: number;
    let exactAgeProgramId: number;
    let memberOnlyProgramId: number;

    beforeAll(async () => {
        // Clean up any leaked state
        const existingUsers = await prisma.person.findMany({
            where: { email: { contains: 'partic-api-test' } },
            select: { id: true }
        });
        const existingUserIds = existingUsers.map(u => u.id);

        await fixtureClient.programParticipant.deleteMany({
            where: { personId: { in: existingUserIds } }
        });

        await deleteMembershipsWithDependents(fixtureClient, { household: { householdMembers: { some: { id: { in: existingUserIds } } } } });

        await prisma.program.deleteMany({
            where: { name: { contains: 'Partic API Test' } }
        });
        
        await prisma.auditLog.deleteMany({
            where: { actorId: { in: existingUserIds } }
        });
        
        await prisma.person.deleteMany({
            where: { id: { in: existingUserIds } }
        });

        // Create Admin
        const admin = await fixtureClient.person.create({
            // Adult DOB: this persona self-enrolls in the conflict-of-interest
            // capacity test, which must reach the capacity limit rather than stop
            // at the known-adult self-gate.
            data: {
                email: 'admin-partic-api-test@example.com',
                name: 'Admin',
                isSysadmin: true,
                dateOfBirth: new Date(Date.now() - (35 * 31556952000)),
                isHouseholdLead: true,
                household: { create: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } },
            }
        });
        adminId = admin.id;

        // Create Lead
        const lead = await fixtureClient.person.create({
            // Adult DOB: this persona self-enrolls in the double-submit test below.
            data: {
                email: 'lead-partic-api-test@example.com',
                name: 'Lead',
                dateOfBirth: new Date(Date.now() - (30 * 31556952000)),
                isHouseholdLead: true,
                household: { create: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } },
            }
        });
        leadId = lead.id;

        // Create Common User (25 years old)
        const commonUser = await fixtureClient.person.create({
            data: {
                email: 'common-partic-api-test@example.com',
                name: 'Common',
                dateOfBirth: new Date(Date.now() - (25 * 31556952000)),
                isHouseholdLead: true,
                household: { create: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } }
            }
        });
        commonId = commonUser.id;

        // Create Other User (underage: 10 years old), in a household with an adult lead
        const otherHousehold = await prisma.household.create({ data: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } });
        const otherGuardian = await fixtureClient.person.create({
            data: {
                email: 'other-guardian-partic-api-test@example.com',
                name: 'Other Guardian',
                isDeclaredAdult: true,
                isHouseholdLead: true,
                householdId: otherHousehold.id
            }
        });
        otherGuardianId = otherGuardian.id;
        const otherUser = await fixtureClient.person.create({
            data: {
                email: 'other-partic-api-test@example.com',
                name: 'Other Underage',
                dateOfBirth: new Date(Date.now() - (10 * 31556952000)),
                householdId: otherHousehold.id
            }
        });
        otherId = otherUser.id;

        // Board member who leads a household containing a 25yo dependent. The
        // board flag lives on the session, not the DB row — see the mocks below.
        const boardHousehold = await prisma.household.create({ data: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } });
        const board = await fixtureClient.person.create({
            data: { email: 'board-partic-api-test@example.com', name: 'Board Parent', isHouseholdLead: true, dateOfBirth: new Date(Date.now() - (40 * 31556952000)), householdId: boardHousehold.id }
        });
        boardId = board.id;
        const dependent = await fixtureClient.person.create({
            data: {
                email: 'dep-partic-api-test@example.com',
                name: 'Board Dependent',
                dateOfBirth: new Date(Date.now() - (25 * 31556952000)),
                householdId: boardHousehold.id
            }
        });
        depId = dependent.id;
        const youthDependent = await fixtureClient.person.create({
            data: {
                email: 'youthdep-partic-api-test@example.com',
                name: 'Board Youth Dependent',
                dateOfBirth: new Date(Date.now() - (10 * 31556952000)),
                householdId: boardHousehold.id
            }
        });
        youthDepId = youthDependent.id;

        // Same household, board flag, but NOT the lead — the case `isHouseholdLead`
        // alone misses. Plus a second dependent so this actor has an own-household
        // target that no other test has already enrolled.
        const boardNonLead = await fixtureClient.person.create({
            data: { email: 'board-nonlead-partic-api-test@example.com', name: 'Board Non-Lead', householdId: boardHousehold.id }
        });
        boardNonLeadId = boardNonLead.id;
        const dependent2 = await fixtureClient.person.create({
            data: {
                email: 'dep2-partic-api-test@example.com',
                name: 'Board Dependent Two',
                dateOfBirth: new Date(Date.now() - (25 * 31556952000)),
                householdId: boardHousehold.id
            }
        });
        dep2Id = dependent2.id;

        const boardRemover = await fixtureClient.person.create({
            data: {
                email: 'board-remover-partic-api-test@example.com',
                name: 'Board Remover',
                isBoardMember: true,
                isHouseholdLead: true,
                household: { create: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } },
            }
        });
        boardRemoverId = boardRemover.id;

        // Create mock programs
        const standardProgram = await prisma.program.create({
            // Priced programs carry a variant — a priced one without it is
            // checkout-broken and the route refuses payment-bound enrollment.
            data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Standard Partic API Test'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), leadMentorId: leadId, orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyVariantId: 'dev-mock-variant-standard-partic' }
        });
        standardProgramId = standardProgram.id;

        const freeProgram = await prisma.program.create({
            data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Free Partic API Test'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), leadMentorId: leadId, orgMemberPriceCents: null, nonOrgMemberPriceCents: null }
        });
        freeProgramId = freeProgram.id;

        // Create a capped program and pre-fill it to its capacity (1 participant)
        const fullProgram = await prisma.program.create({
            data: { 
                leadMentorId: programLeaderId, appliesToYear: 2026, 
                startAt: new Date('2026-01-01'),
                endAt: new Date('2026-12-31'),
                ...fixtureProgramName('Full Partic API Test'), 
                phase: 'RUNNING', 
                enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'),
                maxParticipants: 1,
                participants: {
                    create: { personId: otherId }
                }
            }
        });
        fullProgramId = fullProgram.id;

        const exactAgeProgram = await prisma.program.create({
            data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Age Restricted Partic API Test'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), minAge: 18, maxAge: 21 }
        });
        exactAgeProgramId = exactAgeProgram.id;

        // Treehouse Member (household carries the ACTIVE OrgMembership) + the
        // members-only program they are the only eligible enroller for.
        const memberHousehold = await fixtureClient.household.create({
            data: { name: "Test HH", orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'ACTIVE' } }, ...WITH_EMERGENCY_CONTACT }
        });
        memberHouseholdId = memberHousehold.id;
        const member = await fixtureClient.person.create({
            data: {
                email: 'member-partic-api-test@example.com',
                name: 'Org Member',
                dateOfBirth: new Date(Date.now() - (25 * 31556952000)),
                isHouseholdLead: true,
                householdId: memberHouseholdId
            }
        });
        memberId = member.id;

        const memberOnlyProgram = await prisma.program.create({
            data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Member Only Partic API Test'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), orgMemberOnly: true, orgMemberPriceCents: null, nonOrgMemberPriceCents: null }
        });
        memberOnlyProgramId = memberOnlyProgram.id;
    });

    afterAll(async () => {
        const existingUserIds = [adminId, leadId, commonId, otherId, otherGuardianId, boardId, depId, youthDepId, boardNonLeadId, dep2Id, memberId, boardRemoverId].filter(id => id !== undefined);
        const validProgramIds = [standardProgramId, freeProgramId, fullProgramId, exactAgeProgramId, memberOnlyProgramId].filter(id => id !== undefined);

        if (existingUserIds.length > 0) {
            await fixtureClient.programParticipant.deleteMany({
                where: { personId: { in: existingUserIds } }
            });
        }

        if (validProgramIds.length > 0) {
            await prisma.program.deleteMany({
                where: { id: { in: validProgramIds } }
            });
        }
        
        if (existingUserIds.length > 0) {
            await prisma.auditLog.deleteMany({
                where: { actorId: { in: existingUserIds } }
            });

            await prisma.person.deleteMany({
                where: { id: { in: existingUserIds } }
            });
        }

        if (memberHouseholdId !== undefined) {
            await deleteMembershipsWithDependents(fixtureClient, { householdId: memberHouseholdId });
        }
    });

    const createParams = (id: number) => ({ params: Promise.resolve({ id: id.toString() }) });

    describe('POST /api/programs/[id]/participants', () => {
        it('should return 401 Unauthorized without session', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);

             const req = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: commonId })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(res.status).toBe(401);
        });

        it('should block a common user from enrolling someone else', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: otherId }) // common trying to enroll other
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(res.status).toBe(403);
             
             const data = await res.json();
             expect(data.error).toMatch(/Forbidden/);
        });

        it('should allow a common user to self-enroll into a paid program as PENDING', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: commonId }) // self-enrollment
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.success).toBe(true);
             expect(data.enrollment.personId).toBe(commonId);
             expect(data.enrollment.status).toBe('PENDING');
        });

        describe('while the Board has closed the store to program seats', () => {
            const programIds: number[] = [];
            const mkPriced = async (name: string, claimantShopifyVariantId: string | null) => {
                const p = await prisma.program.create({
                    data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`${name} Partic API Test`), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyVariantId: `dev-mock-variant-${name}`, claimantShopifyVariantId },
                });
                programIds.push(p.id);
                return p.id;
            };
            const enrol = (programId: number) => POST(new Request(`http://localhost:4000/api/programs/${programId}/participants`, {
                method: 'POST',
                body: JSON.stringify({ personId: commonId }),
            }) as unknown as import("next/server").NextRequest, createParams(programId) as unknown as never);

            beforeEach(async () => {
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });
                await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, programStoreClosedAt: new Date() }, update: { programStoreClosedAt: new Date() } });
            });
            afterEach(async () => {
                await prisma.boardSettings.update({ where: { id: 1 }, data: { programStoreClosedAt: null } });
            });
            afterAll(async () => {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: programIds } } });
                await prisma.program.deleteMany({ where: { id: { in: programIds } } });
            });

            it('a family claims and pays on the reserved-seat item', async () => {
                const programId = await mkPriced('closed-claimant', 'dev-mock-claimant-closed');
                const res = await enrol(programId);
                expect(res.status).toBe(200);
                expect((await res.json()).enrollment.status).toBe('PENDING');
                const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
                expect(checkoutVariantId(program)).toBe('dev-mock-claimant-closed');
            });

            it('refuses a claim on a program with only the hidden public item, which nobody can pay', async () => {
                const programId = await mkPriced('closed-public-only', null);
                const res = await enrol(programId);
                expect(res.status).toBe(400);
                expect(await prisma.programParticipant.count({ where: { programId } })).toBe(0);
            });
        });

        it('should allow a common user to self-enroll into a free program as ACTIVE', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: commonId }) // self-enrollment
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.success).toBe(true);
             expect(data.enrollment.personId).toBe(commonId);
             expect(data.enrollment.status).toBe('ACTIVE');
        });

        it('should block self-enrollment if the program is at full capacity', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${fullProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: commonId })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(fullProgramId) as unknown as never);
             expect(res.status).toBe(400); // 400 Bad Request
             
             const data = await res.json();
             expect(data.error).toMatch(/maximum capacity/);
             expect(data.requiresOverride).toBe(true);
        });

        it('should block self-enrollment if out of age constraints', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: otherId } }); // other is 10 years old

             const req = new Request(`http://localhost:4000/api/programs/${exactAgeProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: otherId })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(exactAgeProgramId) as unknown as never);
             expect(res.status).toBe(400);
             
             const data = await res.json();
             expect(data.error).toMatch(/at least 18/);
             expect(data.requiresOverride).toBe(true);
        });

        it('should allow admins to bypass age constraints using override', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${exactAgeProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: otherId, override: true }) // ignoring age rules
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(exactAgeProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.success).toBe(true);
        });

        // INTENT LOCK: a board/isSysadmin override DELIBERATELY overfills a program
        // past maxParticipants FOR SOMEONE ELSE. The override is a confirmed action
        // (the route first names the limits) and is meant to bypass every soft
        // limit: closed enrollment, age, AND capacity. The non-override path cannot
        // overbook (programsParticipantsConcurrency.integration.test.ts), and a
        // conflicted actor cannot bypass at all (see the two tests below).
        it('should allow an admin override to enroll a non-household person into a FULL program (deliberate overfill)', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
             const before = await prisma.programParticipant.count({ where: { programId: fullProgramId } });

             // Unacknowledged, the full program is named and nobody is added.
             const ask = await POST(new Request(`http://localhost:4000/api/programs/${fullProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: commonId, override: true, acknowledgedLimits: [] })
             }) as unknown as import("next/server").NextRequest, createParams(fullProgramId) as unknown as never);
             expect(ask.status).toBe(400);
             expect((await ask.json()).limits).toEqual([{ code: 'FULL', message: 'Program has reached maximum capacity.' }]);
             expect(await prisma.programParticipant.count({ where: { programId: fullProgramId } })).toBe(before);

             const req = new Request(`http://localhost:4000/api/programs/${fullProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: commonId, override: true, acknowledgedLimits: ['FULL'] })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(fullProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.success).toBe(true);
             expect(data.enrollment.status).toBe('ACTIVE'); // a free program

             // Program is now intentionally over its cap of 1.
             const enrolled = await prisma.programParticipant.count({ where: { programId: fullProgramId } });
             expect(enrolled).toBe(2);
        });

        // Conflict of interest: the override is a one-actor decision, so it cannot
        // be spent on the actor's own seat. A sysadmin self-enrolling into a FULL
        // program falls through to the ordinary enforced-limits path.
        it('should NOT let a sysadmin override the capacity limit for their OWN enrollment', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${fullProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: adminId, override: true })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(fullProgramId) as unknown as never);
             expect(res.status).toBe(400);

             const data = await res.json();
             expect(data.error).toMatch(/maximum capacity/);
             expect(data.requiresOverride).toBe(true);

             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: fullProgramId, personId: adminId } },
             });
             expect(row).toBeNull();
        });

        // Same rule one step out: own household is the actor's own interest too.
        it('should NOT let a board member override the age limit for their OWN household member', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

             // depId is 25 — outside the exact-age program's [18, 21] band.
             const req = new Request(`http://localhost:4000/api/programs/${exactAgeProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: depId, override: true })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(exactAgeProgramId) as unknown as never);
             expect(res.status).toBe(400);

             const data = await res.json();
             expect(data.error).toMatch(/maximum age is 21/);
             expect(data.requiresOverride).toBe(true);

             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: exactAgeProgramId, personId: depId } },
             });
             expect(row).toBeNull();
        });

        // A board member is also a parent. Enrolling their own dependent through
        // the public program page must behave like any household lead: PENDING
        // (awaiting Shopify payment), NOT a comped/free enrollment and NOT a
        // scary "bypasses all payment" override prompt.
        it('should make a board parent PAY (PENDING) when enrolling their own dependent in a paid program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

             const req = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: depId }) // no override
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.success).toBe(true);
             expect(data.enrollment.status).toBe('PENDING'); // pays like any parent
        });

        // "Own household" for the comp is shared-household, not lead-of-household:
        // a board member who is an ordinary (non-lead) member of the household pays
        // for their own household member too, and cannot buy the comp with an
        // override.
        it('should make a NON-LEAD board household member PAY (PENDING) for their own household member', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardNonLeadId, isBoardMember: true } });

             const req = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: dep2Id, override: true })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.enrollment.status).toBe('PENDING'); // not a comp
        });

        // Skipping payment takes a stated basis: a board member enrolling someone
        // OUTSIDE their household (the program-ops surface) without one adds a place
        // that waits for payment.
        it('should comp (ACTIVE) only when a board member names the basis for a non-household participant', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

             const compReq = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: otherId, basis: 'COMP' }) // not in board's household
             });
             const compRes = await POST(compReq as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(compRes.status).toBe(200);
             expect((await compRes.json()).enrollment).toMatchObject({ status: 'ACTIVE', enrollmentBasis: 'COMP' });
        });

        // A board/finance comp seats a participant with NO Shopify
        // checkout, so unlike a paid PENDING enrollment nothing ever fires
        // Shopify's own sale-time -1. The comp path must reconcile it (-1),
        // exactly like a paid sale and like scholarship apply — else the
        // storefront keeps showing the taken seat as available (oversell).
        it('comp-add decrements Shopify inventory (-1) for a capped Shopify program', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local'; // arms the adjustProgramInventory mock (logs the delta)
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Comp Shopify Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, orgMemberPriceCents: 1000, shopifyVariantId: 'dev-mock-variant-comp-partic' },
            });
            try {
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardRemoverId, isBoardMember: true } });
                const res = await POST(
                    // CHECKIN_ENV=local arms the keyless-kiosk fallback — send a cookie so
                    // the request isn't hijacked as `kiosk` before the session gate runs.
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'POST',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: otherId, basis: 'COMP' }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                expect(data.enrollment.status).toBe('ACTIVE'); // comp
                expect(data.warning).toBeUndefined();
                // The comp took a seat out of the Shopify pool: relative -1 on the variant.
                expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory by -1 for variant: dev-mock-variant-comp-partic'));
                // Comp is ACTIVE and NOT a hold: I1/I2/I3 keep inventoryHeldAt PENDING-only.
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: otherId } },
                });
                expect(row?.inventoryHeldAt).toBeNull();
                expect(row?.seatTakenWithoutSaleAt).not.toBeNull(); // the -1 is on record
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // Mirror the scholarship / cap-edit Shopify-failure discipline: the DB
        // change stands, the failure is surfaced as a warning (adjustProgramInventory
        // has already logged + emailed sysadmins), and the board reconciles. A comp
        // that half-commits (enrollment rolled back) would be worse than the stock drift.
        //
        // Real failure, no mock: with the Shopify mock OFF (env not `local`) and no
        // SHOPIFY_STORE_DOMAIN/credentials configured, adjustProgramInventory returns
        // false at its credential guard (before any network) — the exact non-fatal
        // failure the warning branch handles.
        it('a comp whose Shopify push fails is kept, stamped, and still gets its seat back on withdrawal', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            const prevDomain = process.env.SHOPIFY_STORE_DOMAIN;
            delete process.env.CHECKIN_ENV;       // mock off → real adjust path
            delete process.env.SHOPIFY_STORE_DOMAIN; // no creds → the push fails after the -1 is recorded (no network)
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Comp Shopify Fail Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, orgMemberPriceCents: 1000, shopifyVariantId: 'dev-mock-variant-comp-fail' },
            });
            try {
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardRemoverId, isBoardMember: true } });
                const res = await POST(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'POST',
                        body: JSON.stringify({ personId: otherId, basis: 'COMP' }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                expect((await res.json()).warning).toMatch(/out of sync/i);
                // No half-commit: the comp enrollment still exists (ACTIVE).
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: otherId } },
                });
                expect(row?.status).toBe('ACTIVE');
                // The -1 is owed in the carry, so the seat counts as taken out of stock.
                expect(row?.seatTakenWithoutSaleAt).not.toBeNull();
                expect((await prisma.program.findUniqueOrThrow({ where: { id: shopifyProgram.id } })).shopifyStockCarry).toBe(-1);

                // Withdrawing the comp puts the seat back: the +1 nets the owed -1 to 0.
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardRemoverId, isBoardMember: true } });
                const del = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        body: JSON.stringify({ personId: otherId, reason: 'Comp withdrawn' }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(del.status).toBe(200);
                expect((await prisma.program.findUniqueOrThrow({ where: { id: shopifyProgram.id } })).shopifyStockCarry).toBe(0);
            } finally {
                process.env.CHECKIN_ENV = prevCheckinEnv;
                if (prevDomain === undefined) delete process.env.SHOPIFY_STORE_DOMAIN;
                else process.env.SHOPIFY_STORE_DOMAIN = prevDomain;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // The three read routes only HIDE an orgMemberOnly program; the POST gate must
        // refuse a non-member who posts the id directly.
        it('should block a non-member from self-enrolling into a members-only program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${memberOnlyProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: commonId })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(memberOnlyProgramId) as unknown as never);
             expect(res.status).toBe(400);

             const data = await res.json();
             expect(data.error).toMatch(/Treehouse Members only/);
             expect(data.requiresOverride).toBe(true);

             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: memberOnlyProgramId, personId: commonId } },
             });
             expect(row).toBeNull();
        });

        it('should allow a Treehouse Member to self-enroll into a members-only program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: memberId } });

             const req = new Request(`http://localhost:4000/api/programs/${memberOnlyProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: memberId })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(memberOnlyProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.success).toBe(true);
             expect(data.enrollment.personId).toBe(memberId);
        });

        // The write gate must admit exactly who the read gates show the
        // program to — a household whose membership fee is paid and whose background check
        // is still with the board sees this program, so it must be able to enroll.
        it('should allow a household that has paid but is awaiting background clearance', async () => {
             const paidPending = await fixtureClient.person.create({
                 data: {
                     email: 'paid-pending-partic-api-test@example.com',
                     name: 'Paid Pending',
                     dateOfBirth: new Date('1990-01-01'),
                     isHouseholdLead: true,
                     household: {
                         create: {
                             name: 'Test HH',
                             ...WITH_EMERGENCY_CONTACT,
                             orgMembership: {
                                 create: {
                                     memberSince: new Date("2026-01-01"),
                                     status: 'NONE',
                                     processes: { create: { kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE'), paidAt: new Date() } },
                                 },
                             },
                         },
                     },
                 },
                 select: { id: true, householdId: true },
             });

             try {
                 (getServerSession as jest.Mock).mockResolvedValue({ user: { id: paidPending.id } });

                 const req = new Request(`http://localhost:4000/api/programs/${memberOnlyProgramId}/participants`, {
                     method: 'POST',
                     body: JSON.stringify({ personId: paidPending.id })
                 });
                 const res = await POST(req as unknown as import("next/server").NextRequest, createParams(memberOnlyProgramId) as unknown as never);
                 expect(res.status).toBe(200);

                 const data = await res.json();
                 expect(data.success).toBe(true);
             } finally {
                 await fixtureClient.programParticipant.deleteMany({ where: { personId: paidPending.id } });
                 await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: paidPending.householdId } } });
                 await deleteMembershipsWithDependents(fixtureClient, { householdId: paidPending.householdId });
                 await prisma.person.delete({ where: { id: paidPending.id } });
             }
        });

        // The members-only gate lives inside enforceLimits, so a confirmed
        // board/sysadmin override still seats a non-member.
        it('should let a confirmed admin override seat a non-member in a members-only program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/programs/${memberOnlyProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: otherId, override: true })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(memberOnlyProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.success).toBe(true);
             expect(data.enrollment.status).toBe('ACTIVE');
        });

        // Only a KNOWN adult may commit themselves. A youth needs a household
        // lead; an unverifiable age is refused too and routed to age capture.
        it('should block a youth from self-enrolling, even into a free program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: otherId } }); // 10 years old

             const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                 method: 'POST',
                 body: JSON.stringify({ personId: otherId })
             });
             const res = await POST(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
             expect(res.status).toBe(403);
             expect((await res.json()).error).toMatch(/household lead must enroll/i);

             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: freeProgramId, personId: otherId } },
             });
             expect(row).toBeNull();
        });

        it('should block a self-enroller whose age is unverifiable, pointing them at age capture', async () => {
             // An adult lead lets the household enroll, so the refusal is about this person's own age.
             const noAgeHousehold = await prisma.household.create({ data: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } });
             const noAgeLead = await fixtureClient.person.create({
                 data: { email: 'noage-lead-partic-api-test@example.com', name: 'No Age Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId: noAgeHousehold.id }
             });
             const noAge = await fixtureClient.person.create({
                 data: { email: 'noage-partic-api-test@example.com', name: 'No Age', householdId: noAgeHousehold.id }
             });
             try {
                 (getServerSession as jest.Mock).mockResolvedValue({ user: { id: noAge.id } });

                 const res = await POST(
                     new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                         method: 'POST',
                         body: JSON.stringify({ personId: noAge.id })
                     }) as unknown as import("next/server").NextRequest,
                     createParams(freeProgramId) as unknown as never,
                 );
                 expect(res.status).toBe(403);
                 // Not the lead-required message: the remedy is to establish an age.
                 expect((await res.json()).error).toMatch(/date of birth|over 25/i);
             } finally {
                 await fixtureClient.programParticipant.deleteMany({ where: { personId: noAge.id } });
                 await prisma.person.deleteMany({ where: { id: { in: [noAge.id, noAgeLead.id] } } });
                 await prisma.household.deleteMany({ where: { householdMembers: { none: {} }, name: "Test HH" } });
             }
        });

        // The gate is about who INITIATES: a lead enrolling their own child is
        // the supported path and must keep working.
        it('should let a household lead enroll a youth in their household', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId } }); // lead, no board flag on the session

             const res = await POST(
                 new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                     method: 'POST',
                     body: JSON.stringify({ personId: youthDepId })
                 }) as unknown as import("next/server").NextRequest,
                 createParams(freeProgramId) as unknown as never,
             );
             expect(res.status).toBe(200);
             expect((await res.json()).enrollment.personId).toBe(youthDepId);
        });

        it("should block a household lead from enrolling another household's person", async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId } }); // lead of boardHousehold only

             const res = await POST(
                 new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                     method: 'POST',
                     body: JSON.stringify({ personId: commonId })
                 }) as unknown as import("next/server").NextRequest,
                 createParams(freeProgramId) as unknown as never,
             );
             expect(res.status).toBe(403);
             expect((await res.json()).error).toMatch(/Forbidden/);
        });

        it('should block a non-lead from enrolling someone in their own household', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardNonLeadId } }); // no board flag on the session

             const res = await POST(
                 new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                     method: 'POST',
                     body: JSON.stringify({ personId: dep2Id })
                 }) as unknown as import("next/server").NextRequest,
                 createParams(freeProgramId) as unknown as never,
             );
             expect(res.status).toBe(403);
             expect((await res.json()).error).toMatch(/Forbidden/);
        });

        it('should return 409 (not 500) when enrolling the same participant twice', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const enroll = () => POST(
                 new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                     method: 'POST',
                     body: JSON.stringify({ personId: leadId }) // self-enroll into free program
                 }) as unknown as import("next/server").NextRequest,
                 createParams(freeProgramId) as unknown as never
             );

             const first = await enroll();
             expect(first.status).toBe(200);

             // Double-submit (UI double-click) — must be a clean 409, not a 500.
             const second = await enroll();
             expect(second.status).toBe(409);
             const data = await second.json();
             expect(data.error).toMatch(/already enrolled/i);

             // No duplicate row, no corruption: exactly one enrollment exists.
             const count = await prisma.programParticipant.count({
                 where: { programId: freeProgramId, personId: leadId }
             });
             expect(count).toBe(1);
        });

        it('lets a family with a PENDING claim back to checkout (409) even once the program is full and closed', async () => {
             const program = await fixtureClient.program.create({
                 data: {
                     leadMentorId: programLeaderId, appliesToYear: 2026,
                     startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Pending Claim Partic API Test'),
                     phase: 'RUNNING', enrollmentStatus: 'CLOSED', maxParticipants: 1,
                     orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyVariantId: 'dev-mock-variant-pending-claim',
                     participants: { create: { personId: commonId, status: 'PENDING' } },
                 },
             });
             try {
                 (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });
                 const res = await POST(
                     new Request(`http://localhost:4000/api/programs/${program.id}/participants`, {
                         method: 'POST',
                         body: JSON.stringify({ personId: commonId })
                     }) as unknown as import("next/server").NextRequest,
                     createParams(program.id) as unknown as never
                 );
                 expect(res.status).toBe(409);
                 expect((await res.json()).error).toMatch(/already enrolled/i);
                 expect(await prisma.programParticipant.count({ where: { programId: program.id } })).toBe(1);
             } finally {
                 await fixtureClient.programParticipant.deleteMany({ where: { programId: program.id } });
                 await prisma.program.delete({ where: { id: program.id } });
             }
        });

        it('refuses a PENDING claim on an ended program with a 400, so no checkout opens', async () => {
             const program = await fixtureClient.program.create({
                 data: {
                     leadMentorId: programLeaderId, appliesToYear: 2026,
                     startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Ended Pending Claim Partic API Test'),
                     phase: 'FINISHED', enrollmentStatus: 'CLOSED', maxParticipants: 1,
                     orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyVariantId: 'dev-mock-variant-ended-claim',
                     participants: { create: { personId: commonId, status: 'PENDING' } },
                 },
             });
             try {
                 (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });
                 const res = await POST(
                     new Request(`http://localhost:4000/api/programs/${program.id}/participants`, {
                         method: 'POST',
                         body: JSON.stringify({ personId: commonId })
                     }) as unknown as import("next/server").NextRequest,
                     createParams(program.id) as unknown as never
                 );
                 expect(res.status).toBe(400);
                 expect((await res.json()).error).toMatch(/program has ended/i);
                 expect(await prisma.programParticipant.count({ where: { programId: program.id } })).toBe(1);
             } finally {
                 await fixtureClient.programParticipant.deleteMany({ where: { programId: program.id } });
                 await prisma.program.delete({ where: { id: program.id } });
             }
        });
    });

    describe('DELETE /api/programs/[id]/participants', () => {
        it('should return 401 Unauthorized without session', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);

             const req = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'DELETE',
                 body: JSON.stringify({ personId: commonId })
             });
             const res = await DELETE(req as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(res.status).toBe(401);
        });

        it('should block a common user from un-enrolling someone else', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${exactAgeProgramId}/participants`, {
                 method: 'DELETE',
                 body: JSON.stringify({ personId: otherId })
             });
             const res = await DELETE(req as unknown as import("next/server").NextRequest, createParams(exactAgeProgramId) as unknown as never);
             expect(res.status).toBe(403);
             
             const data = await res.json();
             expect(data.error).toMatch(/Forbidden/);
        });

        it('should allow the program lead to un-enroll a participant', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

             const req = new Request(`http://localhost:4000/api/programs/${standardProgramId}/participants`, {
                 method: 'DELETE',
                 body: JSON.stringify({ personId: commonId }) // assigned lead removing common from standardProgram
             });
             const res = await DELETE(req as unknown as import("next/server").NextRequest, createParams(standardProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.success).toBe(true);
             // The response must NOT echo the deleted row: it reaches the lead
             // mentor and carries confidential hardship fields.
             expect(data.enrollment).toBeUndefined();
             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: standardProgramId, personId: commonId } },
             });
             expect(row).toBeNull();
        });
        
        // Conflict of interest (Ethics Policy Art. III §III.5): staff do not remove
        // a paid place in their own household; someone outside it does.
        describe('own-household paid place', () => {
            let ledProgramId: number;
            const removeAs = async (user: Record<string, unknown>, personId: number, reason?: string) => {
                (getServerSession as jest.Mock).mockResolvedValue({ user });
                return DELETE(
                    new Request(`http://localhost:4000/api/programs/${ledProgramId}/participants`, {
                        method: 'DELETE',
                        body: JSON.stringify({ personId: personId, reason }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(ledProgramId) as unknown as never,
                );
            };
            const placeOf = (personId: number) => prisma.programParticipant.findUnique({
                where: { programId_personId: { programId: ledProgramId, personId } },
            });

            beforeEach(async () => {
                // Led by the board household's non-lead adult, who holds no board flag here.
                const program = await prisma.program.create({
                    data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Own HH Partic API Test'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), leadMentorId: boardNonLeadId, orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyVariantId: 'dev-mock-variant-own-hh-partic' },
                });
                ledProgramId = program.id;
                await fixtureClient.programParticipant.createMany({
                    data: [depId, commonId].map(personId => ({ programId: ledProgramId, personId, status: 'ACTIVE' as const })),
                });
            });
            afterEach(async () => {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: ledProgramId } });
                await prisma.program.delete({ where: { id: ledProgramId } });
            });

            it("refuses the program leader removing their own household's paid place", async () => {
                const res = await removeAs({ id: boardNonLeadId }, depId);
                expect(res.status).toBe(403);
                expect((await res.json()).error).toMatch(/someone outside your household/i);
                expect(await placeOf(depId)).not.toBeNull();
            });

            it("refuses a board member removing their own household's paid place, even with a reason", async () => {
                await prisma.person.update({ where: { id: boardId }, data: { isBoardMember: true } });
                try {
                    const res = await removeAs({ id: boardId, isBoardMember: true }, depId, 'Family request');
                    expect(res.status).toBe(403);
                    expect((await res.json()).error).toMatch(/someone outside your household/i);
                    expect(await placeOf(depId)).not.toBeNull();
                } finally {
                    await prisma.person.update({ where: { id: boardId }, data: { isBoardMember: false } });
                }
            });

            // Standards of Conduct §XVI.3: only the Board removes a paid place, in writing.
            it("refuses the program leader removing another family's paid place", async () => {
                const res = await removeAs({ id: boardNonLeadId }, commonId, 'Family request');
                expect(res.status).toBe(403);
                expect((await res.json()).error).toBe('Only the Board removes this place.');
                expect(await placeOf(commonId)).not.toBeNull();
            });

            it("refuses a sysadmin who is not on the Board removing a paid place", async () => {
                const res = await removeAs({ id: adminId, isSysadmin: true }, commonId, 'Family request');
                expect(res.status).toBe(403);
                expect((await res.json()).error).toBe('Only the Board removes this place.');
                expect(await placeOf(commonId)).not.toBeNull();
            });

            it("refuses a session that claims the Board role the database does not hold", async () => {
                const res = await removeAs({ id: adminId, isSysadmin: true, isBoardMember: true }, commonId, 'Family request');
                expect(res.status).toBe(403);
                expect(await placeOf(commonId)).not.toBeNull();
            });

            it("refuses a Board member without a written reason (400)", async () => {
                for (const reason of [undefined, '   ']) {
                    const res = await removeAs({ id: boardRemoverId, isBoardMember: true }, commonId, reason);
                    expect(res.status).toBe(400);
                    expect((await res.json()).error).toMatch(/written reason/i);
                }
                expect(await placeOf(commonId)).not.toBeNull();
            });

            it("lets a Board member remove a paid place with a reason, and audits the reason", async () => {
                const res = await removeAs({ id: boardRemoverId, isBoardMember: true }, commonId, '  Family moved away  ');
                expect(res.status).toBe(200);
                // A paid place defaults to a withdrawal, which keeps the row; the reason goes in its audit.
                expect((await placeOf(commonId))?.status).toBe('WITHDRAWN');
                const audit = await prisma.auditLog.findFirst({
                    where: { actorId: boardRemoverId, action: 'EDIT', tableName: 'ProgramParticipant', affectedEntityId: commonId, secondaryAffectedEntity: ledProgramId },
                });
                expect(audit?.newData).toMatchObject({ status: 'WITHDRAWN', reason: 'Family moved away' });
            });

            it("still lets the program leader and a sysadmin remove an unpaid place without a reason", async () => {
                await fixtureClient.programParticipant.update({
                    where: { programId_personId: { programId: ledProgramId, personId: commonId } },
                    data: { status: 'PENDING' },
                });
                const res = await removeAs({ id: boardNonLeadId }, commonId);
                expect(res.status).toBe(200);
                expect(await placeOf(commonId)).toBeNull();

                await fixtureClient.programParticipant.create({ data: { programId: ledProgramId, personId: commonId, status: 'PENDING' } });
                const res2 = await removeAs({ id: adminId, isSysadmin: true }, commonId);
                expect(res2.status).toBe(200);
                expect(await placeOf(commonId)).toBeNull();
            });

            it("lets the program leader and a board member remove their own household's unpaid place", async () => {
                await fixtureClient.programParticipant.update({
                    where: { programId_personId: { programId: ledProgramId, personId: depId } },
                    data: { status: 'PENDING' },
                });
                const res = await removeAs({ id: boardNonLeadId }, depId);
                expect(res.status).toBe(200);
                expect(await placeOf(depId)).toBeNull();

                await fixtureClient.programParticipant.create({ data: { programId: ledProgramId, personId: depId, status: 'PENDING' } });
                await prisma.person.update({ where: { id: boardId }, data: { isBoardMember: true } });
                try {
                    const res2 = await removeAs({ id: boardId, isBoardMember: true }, depId);
                    expect(res2.status).toBe(200);
                    expect(await placeOf(depId)).toBeNull();
                } finally {
                    await prisma.person.update({ where: { id: boardId }, data: { isBoardMember: false } });
                }
            });
        });

        // A youth may not withdraw themselves: beyond matching the enroll gate,
        // withdrawing a scholarship-held seat releases Shopify inventory, a
        // financial side effect that is the household lead's to trigger.
        it('should block a youth from dropping out of their own program', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: otherId } }); // 10 years old

             const req = new Request(`http://localhost:4000/api/programs/${fullProgramId}/participants`, {
                 method: 'DELETE',
                 body: JSON.stringify({ personId: otherId })
             });
             const res = await DELETE(req as unknown as import("next/server").NextRequest, createParams(fullProgramId) as unknown as never);
             expect(res.status).toBe(403);
             expect((await res.json()).error).toMatch(/household lead must withdraw/i);

             // Still enrolled — the refusal wrote nothing.
             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: fullProgramId, personId: otherId } },
             });
             expect(row).not.toBeNull();
        });

        it('should allow an adult to drop out of their own program', async () => {
             // An earlier POST test may already have seated them; make the fixture
             // independent of test order.
             await fixtureClient.programParticipant.upsert({
                 where: { programId_personId: { programId: freeProgramId, personId: commonId } },
                 create: { programId: freeProgramId, personId: commonId, status: 'ACTIVE' },
                 update: { status: 'ACTIVE' },
             });
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                 method: 'DELETE',
                 body: JSON.stringify({ personId: commonId }) // self-removal
             });
             const res = await DELETE(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
             expect(res.status).toBe(200);

             const data = await res.json();
             expect(data.success).toBe(true);
             // An active place defaults to a withdrawal: the row stays as history.
             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: freeProgramId, personId: commonId } },
             });
             expect(row?.status).toBe('WITHDRAWN');
             expect(row?.endedAt).not.toBeNull();
        });

        it('should be idempotent (200, not 500) when un-enrolling a participant twice', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });

             // commonId already withdrew from freeProgram in the test above; a second exit must stay 200.
             const req = new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                 method: 'DELETE',
                 body: JSON.stringify({ personId: commonId })
             });
             const res = await DELETE(req as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
             expect(res.status).toBe(200);
             const data = await res.json();
             expect(data.success).toBe(true);
        });

        it('removes an active place outright when staff choose remove, and rejects an unknown mode', async () => {
             await fixtureClient.programParticipant.upsert({
                 where: { programId_personId: { programId: freeProgramId, personId: otherId } },
                 create: { programId: freeProgramId, personId: otherId, status: 'ACTIVE' },
                 update: { status: 'ACTIVE', endedAt: null },
             });
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
             const del = (mode: string) => DELETE(new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                 method: 'DELETE',
                 body: JSON.stringify({ personId: otherId, mode }),
             }) as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);

             expect((await del('erase')).status).toBe(400);
             expect((await del('remove')).status).toBe(200);
             expect(await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: freeProgramId, personId: otherId } },
             })).toBeNull();
        });

        it('returns 409 and keeps the place when it is paid between the read and an explicit remove', async () => {
             await fixtureClient.programParticipant.upsert({
                 where: { programId_personId: { programId: freeProgramId, personId: otherId } },
                 create: { programId: freeProgramId, personId: otherId, status: 'ACTIVE', shopifyOrderId: '9900777' },
                 update: { status: 'ACTIVE', shopifyOrderId: '9900777', endedAt: null },
             });
             await spendFixtureSeat(freeProgramId, otherId, '9900777');
             // The route read the place while it was still unpaid; orders/paid activated it since.
             const read = jest.spyOn(prisma.programParticipant, 'findUnique')
                 .mockResolvedValueOnce({ status: 'PENDING' } as Awaited<ReturnType<typeof prisma.programParticipant.findUnique>>);
             // A Board member with a reason, so the paid-place gate is not what refuses it.
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardRemoverId, isBoardMember: true } });
             try {
                 const res = await DELETE(new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                     method: 'DELETE',
                     body: JSON.stringify({ personId: otherId, mode: 'remove', reason: 'Never attended' }),
                 }) as unknown as import("next/server").NextRequest, createParams(freeProgramId) as unknown as never);
                 expect(res.status).toBe(409);
             } finally {
                 read.mockRestore();
             }
             const row = await prisma.programParticipant.findUnique({
                 where: { programId_personId: { programId: freeProgramId, personId: otherId } },
             });
             expect(row?.status).toBe('ACTIVE');
             await fixtureClient.programParticipant.delete({ where: { programId_personId: { programId: freeProgramId, personId: otherId } } });
        });

        // Paid while priced, then the Board zeroed the price.
        it.each([
            ['a store order', { shopifyOrderId: '9900123' }],
            ['an approved scholarship', { wasOrgMemberAtApproval: false }],
            ['an outside payment', { enrollmentBasis: 'OUTSIDE_PAYMENT' as const }],
        ])('refuses self-withdrawal of a place paid by %s even when the program is free now', async (_label, paid) => {
             await fixtureClient.programParticipant.upsert({
                 where: { programId_personId: { programId: freeProgramId, personId: commonId } },
                 create: { programId: freeProgramId, personId: commonId, status: 'ACTIVE', ...paid },
                 update: { status: 'ACTIVE', shopifyOrderId: null, wasOrgMemberAtApproval: null, enrollmentBasis: null, endedAt: null, ...paid },
             });
             if ('shopifyOrderId' in paid) await spendFixtureSeat(freeProgramId, commonId, paid.shopifyOrderId);
             try {
                 (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } });
                 const res = await DELETE(
                     new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                         method: 'DELETE',
                         body: JSON.stringify({ personId: commonId }),
                     }) as unknown as import("next/server").NextRequest,
                     createParams(freeProgramId) as unknown as never,
                 );
                 expect(res.status).toBe(403);
                 expect((await prisma.programParticipant.findUnique({
                     where: { programId_personId: { programId: freeProgramId, personId: commonId } },
                 }))?.status).toBe('ACTIVE');
             } finally {
                 await fixtureClient.programParticipant.deleteMany({ where: { programId: freeProgramId, personId: commonId } });
             }
        });

        it('refuses the leader and a non-Board sysadmin removing an order-paid place on a now-free program', async () => {
             // Paid while priced (order on the place), then the Board zeroed the price.
             await fixtureClient.programParticipant.upsert({
                 where: { programId_personId: { programId: freeProgramId, personId: commonId } },
                 create: { programId: freeProgramId, personId: commonId, status: 'ACTIVE', shopifyOrderId: '9900124' },
                 update: { status: 'ACTIVE', shopifyOrderId: '9900124', endedAt: null },
             });
             await spendFixtureSeat(freeProgramId, commonId, '9900124');
             const removeAs = (user: Record<string, unknown>) => {
                 (getServerSession as jest.Mock).mockResolvedValue({ user });
                 return DELETE(
                     new Request(`http://localhost:4000/api/programs/${freeProgramId}/participants`, {
                         method: 'DELETE',
                         body: JSON.stringify({ personId: commonId, reason: 'Family request' }),
                     }) as unknown as import("next/server").NextRequest,
                     createParams(freeProgramId) as unknown as never,
                 );
             };
             try {
                 for (const user of [{ id: leadId }, { id: adminId, isSysadmin: true }]) {
                     const res = await removeAs(user);
                     expect(res.status).toBe(403);
                     expect((await res.json()).error).toBe('Only the Board removes this place.');
                 }
                 const row = await prisma.programParticipant.findUnique({
                     where: { programId_personId: { programId: freeProgramId, personId: commonId } },
                 });
                 expect(row?.status).toBe('ACTIVE');
             } finally {
                 await fixtureClient.programParticipant.deleteMany({ where: { programId: freeProgramId, personId: commonId } });
             }
        });

        // Hold-ledger (product decision 2026-07-06): withdrawal is release path
        // (a) — a denied applicant who withdraws instead of paying gets their
        // held seat back, exactly once (double-withdraw is the existing
        // idempotent no-op above, and must not fire a second +1).
        it('releases a held scholarship seat back to Shopify (+1) on withdrawal, exactly once', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Withdraw Shopify Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: 'dev-mock-variant-withdraw-partic' },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: {
                        programId: shopifyProgram.id,
                        personId: commonId,
                        status: 'PENDING',
                        feeHelpRequest: 'DENIED',
                        inventoryHeldAt: new Date(),
                        paymentPlanDeniedAt: new Date(),
                    },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } }); // self-withdraw

                const res = await DELETE(
                    // CHECKIN_ENV=local arms the keyless-kiosk fallback in
                    // authenticateRequest, which hijacks any cookie-less request as
                    // `kiosk` -> 403 before the session/role gate runs — send a cookie.
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const withdrawData = await res.json();
                expect(withdrawData.warning).toBeUndefined();
                // Scholarship release path already fires +1; it is
                // NOT the manual-restock notice case.
                expect(withdrawData.notice).toBeUndefined();
                expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory by 1 for variant: dev-mock-variant-withdraw-partic'));

                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: commonId } },
                });
                expect(row).toBeNull();

                // Double-withdraw: idempotent 200 (P2025), no second +1.
                logSpy.mockClear();
                const second = await DELETE(
                    // CHECKIN_ENV=local arms the keyless-kiosk fallback in
                    // authenticateRequest, which hijacks any cookie-less request as
                    // `kiosk` -> 403 before the session/role gate runs — send a cookie.
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(second.status).toBe(200);
                expect((await second.json()).idempotent).toBe(true);
                expect(logSpy).not.toHaveBeenCalled();
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // Removing an ACTIVE seat frees the room but does NOT auto-restock
        // Shopify (paid/comped seats are only put back on sale by a human). The
        // route returns an advisory `notice` and fires NO +1 — the staffer
        // decides whether to restock. Staff-only: only sysadmin/board
        // can actually act on the notice in Shopify.
        it('advises (notice) on ACTIVE removal from a capped Shopify program when staff removes, and does NOT +1', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local'; // arms the adjustProgramInventory mock (logs the delta)
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Notice Shopify Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, shopifyVariantId: 'dev-mock-variant-notice-partic' },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'ACTIVE' },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } }); // staff removal

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                expect(data.notice).toMatch(/NOT put back on sale automatically/i);
                expect(data.warning).toBeUndefined();
                // Freed seat is NOT auto-restocked: no positive-delta Shopify call.
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory by 1'));
                // Seat-freeing itself is unaffected by who removed it.
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: commonId } },
                });
                expect(row?.status).toBe('WITHDRAWN');
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        it('does not advise a +1 restock when staff removes an ACTIVE child after the sale ended', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2099-12-31'), ...fixtureProgramName('Notice Sale Ended Partic API Test'), enrollmentStatus: 'CLOSED', maxParticipants: 5, shopifyVariantId: 'dev-mock-variant-notice-ended', saleEndedAt: new Date() },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'ACTIVE' },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                expect(data.notice).toBeUndefined();
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory'));
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        it('does not advise a +1 restock when the program is over capacity (the seat pays its shortfall)', async () => {
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2099-12-31'), ...fixtureProgramName('Notice Over Capacity Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, shopifyVariantId: 'dev-mock-variant-notice-over', shopifyStockCarry: -2 },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'ACTIVE' },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                expect((await res.json()).notice).toBeUndefined();
            } finally {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // Removing a place returns its seat (+1) only when the app recorded taking it
        // without a sale. A comp or approval with no record (its -1 failed, or it
        // joined while the program was free) and a paid place return nothing.
        it.each([
            ['comped/approved with its -1 recorded', null, new Date(), true],
            ['comped/approved with no -1 recorded', null, null, false],
            ['paid', 'order-paid-1', null, false],
        ])('board removal of a %s place', async (_label, shopifyOrderId, seatTakenWithoutSaleAt, returnsSeat) => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: {
                    leadMentorId: programLeaderId, appliesToYear: 2026,
                    startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Comp Return Partic API Test'),
                    enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, shopifyVariantId: 'dev-mock-variant-comp-return',
                    orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000,
                },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'ACTIVE', shopifyOrderId, seatTakenWithoutSaleAt },
                });
                if (shopifyOrderId) await spendFixtureSeat(shopifyProgram.id, commonId, shopifyOrderId);
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardRemoverId, isBoardMember: true } });

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId, reason: 'Board decision' }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                const plusOnes = logSpy.mock.calls.filter(([m]) => String(m).includes('Would adjust inventory by 1 ')).length;
                expect(plusOnes).toBe(returnsSeat ? 1 : 0);
                if (returnsSeat) expect(data.notice).toBeUndefined();
                else expect(data.notice).toMatch(/NOT put back on sale automatically/i);
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // The lead mentor is authorized to remove the participant (same
        // seat-freeing outcome as staff above), but can't act on Shopify
        // inventory, so the advisory must not reach them.
        it('does NOT advise (no notice) on ACTIVE removal from a capped Shopify program when the lead mentor removes', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Notice Lead Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, shopifyVariantId: 'dev-mock-variant-notice-lead', leadMentorId: leadId },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'ACTIVE' },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } }); // lead-mentor removal

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                expect(data.notice).toBeUndefined();
                expect(data.warning).toBeUndefined();
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory by 1'));
                // Seat-freeing itself is unaffected: the row is still gone.
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: commonId } },
                });
                expect(row?.status).toBe('WITHDRAWN');
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // Same for self-removal (e.g. a parent withdrawing themselves via
        // the public program page) — authorized to free the seat, but not to act
        // on Shopify inventory.
        it('does NOT advise (no notice) on ACTIVE removal from a capped Shopify program on self-removal', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Notice Self Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, shopifyVariantId: 'dev-mock-variant-notice-self' },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'ACTIVE' },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } }); // self-removal

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                expect(data.notice).toBeUndefined();
                expect(data.warning).toBeUndefined();
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory by 1'));
                // Seat-freeing itself is unaffected: the row is still gone.
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: commonId } },
                });
                expect(row?.status).toBe('WITHDRAWN');
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // A PENDING non-scholarship row never took a seat, so removing it frees
        // nothing and carries no notice.
        it('does NOT advise (no notice) when removing a PENDING participant with no hold', async () => {
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Notice Pending Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 5, shopifyVariantId: 'dev-mock-variant-notice-pending' },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'PENDING' },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } }); // self-removal

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                expect(data.notice).toBeUndefined();
            } finally {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        // Uncapped programs track no inventory (inventory_management=null), so an
        // ACTIVE removal there frees no tracked seat — no notice, no Shopify call.
        it('does NOT advise (no notice) on ACTIVE removal from an UNCAPPED program', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const uncappedProgram = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Notice Uncapped Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: null, shopifyVariantId: 'dev-mock-variant-notice-uncapped' },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: uncappedProgram.id, personId: commonId, status: 'ACTIVE' },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } }); // self-removal

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${uncappedProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(uncappedProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                const data = await res.json();
                expect(data.notice).toBeUndefined();
                expect(logSpy).not.toHaveBeenCalled();
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: uncappedProgram.id } });
                await prisma.program.delete({ where: { id: uncappedProgram.id } });
            }
        });

        it.each([
            ['PENDING', 200],
            ['ACTIVE', 403],
        ] as const)('lets a household lead withdraw their own %s child from a priced program only while unpaid (%i)', async (status, expected) => {
            const priced = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Lead Withdraw Priced ${status} Partic API Test`), enrollmentStatus: 'OPEN', nonOrgMemberPriceCents: 5000 },
            });
            try {
                await fixtureClient.programParticipant.create({ data: { programId: priced.id, personId: youthDepId, status } });
                // No board flag on the session: the household-lead path alone decides it.
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId } });

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${priced.id}/participants`, {
                        method: 'DELETE',
                        body: JSON.stringify({ personId: youthDepId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(priced.id) as unknown as never,
                );
                expect(res.status).toBe(expected);
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: priced.id, personId: youthDepId } },
                });
                if (expected === 403) {
                    expect((await res.json()).error).toMatch(/only the board can withdraw/i);
                    expect(row).not.toBeNull();
                } else {
                    expect(row).toBeNull();
                }
            } finally {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: priced.id } });
                await prisma.program.delete({ where: { id: priced.id } });
            }
        });

        it.each([
            ['PENDING', 200],
            ['ACTIVE', 403],
        ] as const)('lets an adult withdraw their own %s place in a priced program only while unpaid (%i)', async (status, expected) => {
            const priced = await prisma.program.create({
                data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Self Withdraw Priced ${status} Partic API Test`), enrollmentStatus: 'OPEN', nonOrgMemberPriceCents: 5000 },
            });
            try {
                await fixtureClient.programParticipant.create({ data: { programId: priced.id, personId: commonId, status } });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: commonId } }); // self-removal

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${priced.id}/participants`, {
                        method: 'DELETE',
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(priced.id) as unknown as never,
                );
                expect(res.status).toBe(expected);
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: priced.id, personId: commonId } },
                });
                if (expected === 403) {
                    expect((await res.json()).error).toMatch(/only the board can withdraw/i);
                    expect(row).not.toBeNull();
                } else {
                    expect(row).toBeNull();
                }
            } finally {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: priced.id } });
                await prisma.program.delete({ where: { id: priced.id } });
            }
        });

        // The lead path's paid check lives in the delete itself, so a row that
        // turned ACTIVE after any earlier read is still refused, never deleted.
        it('refuses the unpaid-only delete once the row is ACTIVE, keeping the row', async () => {
            await fixtureClient.programParticipant.upsert({
                where: { programId_personId: { programId: freeProgramId, personId: youthDepId } },
                create: { programId: freeProgramId, personId: youthDepId, status: 'ACTIVE' },
                update: { status: 'ACTIVE' },
            });
            try {
                await expect(deleteAndReleaseHold(freeProgramId, youthDepId, {}, 'PENDING'))
                    .rejects.toMatchObject({ code: 'P2025' });
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: freeProgramId, personId: youthDepId } },
                });
                expect(row?.status).toBe('ACTIVE');
            } finally {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: freeProgramId, personId: youthDepId } });
            }
        });

        it("refuses a household lead withdrawing another household's child", async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId } });

            const res = await DELETE(
                new Request(`http://localhost:4000/api/programs/${fullProgramId}/participants`, {
                    method: 'DELETE',
                    body: JSON.stringify({ personId: otherId }),
                }) as unknown as import("next/server").NextRequest,
                createParams(fullProgramId) as unknown as never,
            );
            expect(res.status).toBe(403);
            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId: fullProgramId, personId: otherId } },
            });
            expect(row).not.toBeNull();
        });

        // Lead mentors must never learn scholarship / payment-plan status, so
        // withdrawing a scholarship-held seat must look like any other removal.
        it('gives a lead mentor no scholarship information when withdrawing a held seat', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Held Lead Partic API Test'), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: 'dev-mock-variant-held-lead', leadMentorId: leadId },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: shopifyProgram.id, personId: commonId, status: 'PENDING', feeHelpRequest: 'DENIED', inventoryHeldAt: new Date(), paymentPlanDeniedAt: new Date() },
                });
                (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

                const res = await DELETE(
                    new Request(`http://localhost:4000/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: commonId }),
                    }) as unknown as import("next/server").NextRequest,
                    createParams(shopifyProgram.id) as unknown as never,
                );
                expect(res.status).toBe(200);
                expect(await res.json()).toEqual({ success: true });
                // The hold is still released server-side.
                expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory by 1 for variant: dev-mock-variant-held-lead'));
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });
    });
});
