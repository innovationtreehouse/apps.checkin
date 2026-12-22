/**
 * @jest-environment node
 */
import { POST } from '@/app/api/membership-ops/people/[id]/household/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { expectAuditRow, auditJson } from '@/test-helpers/expectAuditRow';
import { SELF_GRANT_REFUSAL_TABLE } from '@/lib/membership/selfGrantGuard';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { withArchivedHouseholds } from '@/lib/household/archived';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

describe('Admin Participant Household API Integration Tests', () => {
    let testAdminId: number;
    let testUserId: number;
    let testParticipantId: number;
    let testHouseholdId: number;
    let testAdminHouseholdId: number;
    let housemateLeadId: number;
    // Named like the subject so the per-test cleanup removes them too.
    const OTHER_LEAD = { name: 'Subject Test', email: 'housemate-household-api-test@example.com' };

    beforeAll(async () => {
        // Clean up any leaked state
        await deleteMembershipsWithDependents(fixtureClient, {});
        await prisma.person.deleteMany({
            where: { household: { householdMembers: { some: { email: { contains: 'household-api-test' } } } } }
        });
        await prisma.household.deleteMany({
            where: { name: { contains: 'Household API Test' } }
        });

        const admin = await fixtureClient.person.create({
            data: { email: 'admin-household-api-test@example.com', name: 'Admin Test', isSysadmin: true, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        testAdminId = admin.id;
        testAdminHouseholdId = admin.householdId;

        const user = await fixtureClient.person.create({
            data: { email: 'user-household-api-test@example.com', name: 'User Test', householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        testUserId = user.id;

        const household = await prisma.household.create({
            data: { name: 'Household API Test 1' }
        });
        testHouseholdId = household.id;
        await fixtureClient.person.create({
            data: { email: 'target-lead-household-api-test@example.com', name: 'Target Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId: testHouseholdId }
        });
    });

    afterAll(async () => {
        await deleteMembershipsWithDependents(fixtureClient, {});
        await prisma.person.deleteMany({
            where: { household: { householdMembers: { some: { email: { contains: 'household-api-test' } } } } }
        });
        await prisma.household.deleteMany({
            where: { name: { contains: 'Household API Test' } }
        });
    });

    function moveRequest(personId: number, body: Record<string, unknown>) {
        return new Request(`http://localhost:4000/api/membership-ops/people/${personId}/household`, {
            method: 'POST',
            body: JSON.stringify(body),
        }) as unknown as import('next/server').NextRequest;
    }

    /** Makes the subject a lead too, beside the household's other lead. */
    function makeSubjectLead() {
        return prisma.person.update({ where: { id: testParticipantId }, data: { isHouseholdLead: true } });
    }

    /** Makes the subject their household's only lead and only member. */
    async function makeSubjectLeadAlone() {
        const subject = await makeSubjectLead();
        await prisma.person.delete({ where: { id: housemateLeadId } });
        return subject;
    }

    beforeEach(async () => {
        const participant = await fixtureClient.person.create({
            data: { email: 'subject-household-api-test@example.com', name: 'Subject Test', isDeclaredAdult: true, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }, OTHER_LEAD) }
        });
        testParticipantId = participant.id;
        const housemate = await prisma.person.findFirstOrThrow({ where: { householdId: participant.householdId, isHouseholdLead: true } });
        housemateLeadId = housemate.id;
    });

    afterEach(async () => {
        await deleteMembershipsWithDependents(fixtureClient, {});
        await prisma.person.deleteMany({
            where: { name: 'Subject Test' }
        });
        // createNew names the household after the subject.
        await prisma.household.deleteMany({
            where: { name: "Subject Test's Household" }
        });
    });

    describe("POST /api/membership-ops/people/[id]/household — actor's own household", () => {
        function moveReq(personId: number, body: Record<string, unknown>) {
            return new Request(`http://localhost:4000/api/membership-ops/people/${personId}/household`, {
                method: 'POST',
                body: JSON.stringify(body),
            }) as unknown as import('next/server').NextRequest;
        }

        beforeEach(() => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
        });

        it("refuses moving a member of the actor's household out -> 403, unchanged", async () => {
            const spouse = await fixtureClient.person.update({ where: { id: testParticipantId }, data: { householdId: testAdminHouseholdId } });
            const res = await POST(moveReq(spouse.id, { createNew: true }), { params: Promise.resolve({ id: String(spouse.id) }) });
            expect(res.status).toBe(403);
            const after = await prisma.person.findUnique({ where: { id: spouse.id }, select: { householdId: true } });
            expect(after?.householdId).toBe(testAdminHouseholdId);
        });

        it("refuses moving someone into the actor's household -> 403, unchanged", async () => {
            const before = await prisma.person.findUniqueOrThrow({ where: { id: testParticipantId }, select: { householdId: true } });
            const res = await POST(moveReq(testParticipantId, { householdId: testAdminHouseholdId }), { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(403);
            const after = await prisma.person.findUnique({ where: { id: testParticipantId }, select: { householdId: true } });
            expect(after?.householdId).toBe(before.householdId);
        });

        it("audits a refused move into the actor's household as a self-grant refusal", async () => {
            const res = await POST(moveReq(testParticipantId, { householdId: testAdminHouseholdId }), { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(403);
            const row = await prisma.auditLog.findFirst({
                where: { actorId: testAdminId, tableName: SELF_GRANT_REFUSAL_TABLE, affectedEntityId: testAdminHouseholdId },
                orderBy: { id: 'desc' },
            });
            expect(auditJson(row?.newData).reason).toBe('own_household');
        });

        it.each([
            ['out of a DENIED household', 'source'],
            ['into a DENIED household', 'target'],
        ] as const)('refuses moving someone %s -> 409, unchanged, and raises it to the board', async (_label, deniedSide) => {
            const subject = await prisma.person.findUniqueOrThrow({ where: { id: testParticipantId }, select: { householdId: true } });
            const deniedHouseholdId = deniedSide === 'source' ? subject.householdId : testHouseholdId;
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: deniedHouseholdId, status: 'DENIED' } });
            try {
                const res = await POST(moveReq(testParticipantId, { householdId: testHouseholdId }), { params: Promise.resolve({ id: String(testParticipantId) }) });
                expect(res.status).toBe(409);
                const after = await prisma.person.findUnique({ where: { id: testParticipantId }, select: { householdId: true } });
                expect(after?.householdId).toBe(subject.householdId);
                expect(await prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', personId: testParticipantId } })).toBe(1);
            } finally {
                await prisma.paymentException.deleteMany({ where: { personId: testParticipantId } });
            }
        });

        it('refuses a move whose source changed and was denied after the pre-check -> 409, unchanged', async () => {
            const deniedId = await householdWithLead(fixtureClient, { name: 'Household API Test Later Denied' }, { name: 'Subject Test' });
            const realTransaction = prisma.$transaction.bind(prisma) as (fn: unknown) => Promise<unknown>;
            // Once: the route's own nested calls (the lead demote's savepoint) pass through.
            const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (fn: unknown) => {
                // A concurrent move into `denied` commits, then the household is denied.
                await fixtureClient.person.update({ where: { id: testParticipantId }, data: { householdId: deniedId } });
                await fixtureClient.orgMembership.upsert({ where: { householdId: deniedId }, create: { memberSince: new Date("2026-01-01"), householdId: deniedId, status: 'DENIED' }, update: {} });
                return realTransaction(fn);
            }) as unknown as typeof prisma.$transaction);
            try {
                const res = await POST(moveReq(testParticipantId, { householdId: testHouseholdId }), { params: Promise.resolve({ id: String(testParticipantId) }) });
                expect(res.status).toBe(409);
                expect((await res.json()).error).toMatch(/moved to another household while you were working/);
            } finally {
                spy.mockRestore();
            }
            const after = await prisma.person.findUnique({ where: { id: testParticipantId }, select: { householdId: true } });
            expect(after?.householdId).toBe(deniedId);
        });

        it('refuses moving yourself -> 403', async () => {
            const res = await POST(moveReq(testAdminId, { householdId: testHouseholdId }), { params: Promise.resolve({ id: String(testAdminId) }) });
            expect(res.status).toBe(403);
            const after = await prisma.person.findUnique({ where: { id: testAdminId }, select: { householdId: true } });
            expect(after?.householdId).toBe(testAdminHouseholdId);
        });
    });

    describe('POST /api/membership-ops/people/[id]/household', () => {
        it('should return 403 Forbidden for non-admin users', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testUserId, isSysadmin: false, isBoardMember: false }
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ householdId: testHouseholdId })
            });

            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(403);
        });

        it('should successfully add a participant to an existing household', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const subjectBefore = await prisma.person.findUnique({ where: { id: testParticipantId } });
            const priorHouseholdId = subjectBefore!.householdId;

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ householdId: testHouseholdId })
            });

            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.participant.householdId).toBe(testHouseholdId);

            const updatedParticipant = await prisma.person.findUnique({ where: { id: testParticipantId } });
            expect(updatedParticipant?.householdId).toBe(testHouseholdId);

            // The move MUST be audited with the acting admin and the prior→new
            // household — the route's only record of who reassigned the person.
            const log = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Person', affectedEntityId: testParticipantId });
            expect(log.actorId).toBe(testAdminId);
            expect(auditJson(log.oldData).householdId).toBe(priorHouseholdId);
            expect(auditJson(log.newData).householdId).toBe(testHouseholdId);
            expect(auditJson(log.oldData)).not.toHaveProperty('isHouseholdLead');
        });

        it.each([
            ['an empty household', false],
            ['a household whose members include no lead', true],
        ] as const)('refuses moving someone into %s -> 409, unchanged', async (_label, withMember) => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
            const leaderless = await prisma.household.create({ data: { name: 'Household API Test Leaderless' } });
            if (withMember) {
                await fixtureClient.person.create({ data: { email: 'member-household-api-test@example.com', name: 'Subject Test', isDeclaredAdult: true, householdId: leaderless.id } });
            }
            const before = await prisma.person.findUniqueOrThrow({ where: { id: testParticipantId }, select: { householdId: true } });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ householdId: leaderless.id })
            });
            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(409);
            expect((await res.json()).error).toMatch(/has no lead/);

            const after = await prisma.person.findUnique({ where: { id: testParticipantId }, select: { householdId: true } });
            expect(after?.householdId).toBe(before.householdId);
        });

        it('clears the lead flag when a lead is moved to another household (a1 de-lead-on-transfer)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            // Make the subject a lead of their OWN (beforeEach-created) household, beside a co-lead who stays.
            await makeSubjectLead();

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ householdId: testHouseholdId })
            });
            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(200);

            const moved = await prisma.person.findUnique({ where: { id: testParticipantId } });
            expect(moved?.householdId).toBe(testHouseholdId);
            // Leadership does NOT travel on a move: isHouseholdLead means "lead of
            // their own household", and this is now a different household — they
            // must be re-promoted to lead it.
            expect(moved?.isHouseholdLead).toBe(false);

            const log = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Person', affectedEntityId: testParticipantId });
            expect(auditJson(log.oldData)).toMatchObject({ isHouseholdLead: true });
            expect(auditJson(log.newData)).toMatchObject({ householdId: testHouseholdId, isHouseholdLead: false });
        });

        it('should successfully create a new household for the participant', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ createNew: true })
            });

            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.participant.householdId).not.toBeNull();
            expect(data.participant.householdId).not.toBe(testHouseholdId);

            const newHouseholdId = data.participant.householdId;
            expect(data.participant.isHouseholdLead).toBe(true);

            // Sole lead of the household that was just created for them.
            const leads = await prisma.person.findMany({
                where: { householdId: newHouseholdId, isHouseholdLead: true },
                select: { id: true }
            });
            expect(leads.map(l => l.id)).toEqual([testParticipantId]);
        });

        it('moves the lead flag with a lead who is given a new household of their own', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const subjectBefore = await prisma.person.findUnique({ where: { id: testParticipantId } });
            const priorHouseholdId = subjectBefore!.householdId!;
            await makeSubjectLead();

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ createNew: true })
            });
            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.participant.householdId).not.toBe(priorHouseholdId);

            // They lead the NEW household, and the old one keeps its other lead.
            const moved = await prisma.person.findUnique({ where: { id: testParticipantId } });
            expect(moved?.isHouseholdLead).toBe(true);
            expect(moved?.householdId).toBe(data.participant.householdId);
            const oldLeads = await prisma.person.findMany({ where: { householdId: priorHouseholdId, isHouseholdLead: true }, select: { id: true } });
            expect(oldLeads.map((l) => l.id)).toEqual([housemateLeadId]);
        });

        it.each([
            ['to another household', () => ({ householdId: testHouseholdId })],
            ['to a new household', () => ({ createNew: true })],
        ])('moves a lead alone in their household %s and archives the emptied household', async (_label, body) => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
            const before = await makeSubjectLeadAlone();

            const res = await POST(moveRequest(testParticipantId, body()), { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(200);

            const moved = await prisma.person.findUniqueOrThrow({ where: { id: testParticipantId } });
            expect(moved.householdId).not.toBe(before.householdId);
            const left = await withArchivedHouseholds((tx) => tx.household.findUniqueOrThrow({ where: { id: before.householdId } }));
            expect(left.archivedAt).not.toBeNull();

            const personLog = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Person', affectedEntityId: testParticipantId });
            expect(personLog.actorId).toBe(testAdminId);
            expect(auditJson(personLog.oldData)).toMatchObject({ householdId: before.householdId, isHouseholdLead: true });
            const householdLog = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Household', affectedEntityId: before.householdId });
            expect(householdLog.actorId).toBe(testAdminId);
            expect(auditJson(householdLog.newData)).toHaveProperty('archivedAt');
        });

        it.each([
            ['to another household', () => ({ householdId: testHouseholdId })],
            ['to a new household', () => ({ createNew: true })],
        ])('refuses moving a household\'s only lead who lives with others %s -> 409, unchanged', async (_label, body) => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
            const before = await makeSubjectLead();
            await prisma.person.update({ where: { id: housemateLeadId }, data: { isHouseholdLead: false } });

            const res = await POST(moveRequest(testParticipantId, body()), { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(409);
            expect((await res.json()).error).toMatch(/only lead/);

            const unmoved = await prisma.person.findUnique({ where: { id: testParticipantId } });
            expect(unmoved).toMatchObject({ householdId: before.householdId, isHouseholdLead: true });
            expect((await prisma.household.findUniqueOrThrow({ where: { id: before.householdId } })).archivedAt).toBeNull();
        });

        it('refuses moving a lead alone in their household when the household cannot be archived, writing nothing', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
            const before = await makeSubjectLeadAlone();
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: before.householdId, status: 'ACTIVE' } });
            const auditRowsBefore = await prisma.auditLog.count();

            const res = await POST(moveRequest(testParticipantId, { createNew: true }), { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(409);
            expect((await res.json()).error).toMatch(/current Treehouse membership/);

            const unmoved = await prisma.person.findUnique({ where: { id: testParticipantId } });
            expect(unmoved).toMatchObject({ householdId: before.householdId, isHouseholdLead: true });
            expect((await prisma.household.findUniqueOrThrow({ where: { id: before.householdId } })).archivedAt).toBeNull();
            expect(await prisma.household.count({ where: { name: "Subject Test's Household" } })).toBe(0);
            expect(await prisma.auditLog.count()).toBe(auditRowsBefore);
        });

        // A youth cannot be a household lead (addHouseholdLead's youth exclusion),
        // and a household with no possible lead must not be created at all — the
        // whole reassign is refused, not partially applied.
        it('refuses createNew on a youth and creates no household', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const twelveYearsAgo = new Date();
            twelveYearsAgo.setFullYear(twelveYearsAgo.getFullYear() - 12);
            await prisma.person.update({
                where: { id: testParticipantId },
                data: { dateOfBirth: twelveYearsAgo }
            });
            const priorHouseholdId = (await prisma.person.findUnique({ where: { id: testParticipantId } }))!.householdId;

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ createNew: true })
            });
            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(400);
            expect((await res.json()).error).toMatch(/youth cannot lead a household/i);

            // The household create and the move roll back with the refused promotion.
            const unmoved = await prisma.person.findUnique({ where: { id: testParticipantId } });
            expect(unmoved?.householdId).toBe(priorHouseholdId);
            expect(await prisma.household.count({ where: { name: "Subject Test's Household" } })).toBe(0);
        });

        it('refuses createNew on a person with no age on file, says what to add, and creates no household', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
            const before = await prisma.person.update({ where: { id: testParticipantId }, data: { isDeclaredAdult: false, dateOfBirth: null } });

            const res = await POST(moveRequest(testParticipantId, { createNew: true }), { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(400);
            expect((await res.json()).error).toMatch(/Add this person's date of birth, or confirm they are over 25/);

            const unmoved = await prisma.person.findUniqueOrThrow({ where: { id: testParticipantId } });
            expect(unmoved.householdId).toBe(before.householdId);
            expect(await prisma.household.count({ where: { name: "Subject Test's Household" } })).toBe(0);
        });

        it('refuses createNew on a youth already flagged a lead, leaving the flag as it was', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const twelveYearsAgo = new Date();
            twelveYearsAgo.setFullYear(twelveYearsAgo.getFullYear() - 12);
            await prisma.person.update({
                where: { id: testParticipantId },
                data: { dateOfBirth: twelveYearsAgo, isHouseholdLead: true }
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify({ createNew: true })
            });
            const res = await POST(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(testParticipantId) }) });
            expect(res.status).toBe(400);

            // The de-lead that precedes the promotion must roll back too — a refused
            // reassign leaves the person exactly as it found them.
            const unmoved = await prisma.person.findUnique({ where: { id: testParticipantId } });
            expect(unmoved?.isHouseholdLead).toBe(true);
        });
    });

    describe('POST /api/membership-ops/people/[id]/household — emergency-contact flags', () => {
        const CONTACT = 'EC Move Test Contact';

        function move(body: Record<string, unknown>) {
            const req = new Request(`http://localhost:4000/api/membership-ops/people/${testParticipantId}/household`, {
                method: 'POST',
                body: JSON.stringify(body),
            }) as unknown as import('next/server').NextRequest;
            return POST(req, { params: Promise.resolve({ id: String(testParticipantId) }) });
        }

        /** A contact sharing the subject's email, optionally already flagged against them. */
        function contactMatchingSubject(householdId: number, flagged: boolean) {
            return prisma.emergencyContact.create({
                data: {
                    householdId, name: CONTACT, phone: '(555) 555-0199', phoneDigits: '5555550199',
                    email: 'subject-household-api-test@example.com', emailNorm: 'subject-household-api-test@example.com',
                    ...(flagged ? { conflictParticipantId: testParticipantId, conflictedAt: new Date() } : {}),
                },
            });
        }

        function flagOf(contactId: number) {
            return prisma.emergencyContact.findUniqueOrThrow({ where: { id: contactId }, select: { conflictParticipantId: true } });
        }

        beforeEach(() => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
        });

        afterEach(async () => {
            await prisma.emergencyContact.deleteMany({ where: { name: CONTACT } });
        });

        it("clears the old household's flag on a contact that matched the moved person", async () => {
            const { householdId: oldHouseholdId } = await prisma.person.findUniqueOrThrow({ where: { id: testParticipantId } });
            const contact = await contactMatchingSubject(oldHouseholdId, true);

            const res = await move({ householdId: testHouseholdId });
            expect(res.status).toBe(200);

            expect((await flagOf(contact.id)).conflictParticipantId).toBeNull();
        });

        it("flags the new household's contact that matches the moved person", async () => {
            const contact = await contactMatchingSubject(testHouseholdId, false);

            const res = await move({ householdId: testHouseholdId });
            expect(res.status).toBe(200);

            expect((await flagOf(contact.id)).conflictParticipantId).toBe(testParticipantId);
        });

        it('changes no flags on a same-household request', async () => {
            const { householdId } = await prisma.person.findUniqueOrThrow({ where: { id: testParticipantId } });
            const contact = await contactMatchingSubject(householdId, false);

            const res = await move({ householdId });
            expect(res.status).toBe(200);

            expect((await flagOf(contact.id)).conflictParticipantId).toBeNull();
        });
    });
});
