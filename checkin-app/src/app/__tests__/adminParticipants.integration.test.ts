/**
 * @jest-environment node
 */
/**
 * Integration Tests for Admin Participants API
 * Tests POST (create participant with parent/household logic)
 */

import { POST } from '@/app/api/membership-ops/people/route';
import { PUT } from '@/app/api/membership-ops/people/[id]/route';
import prisma from '@/lib/prisma';
import { SAME_NAME_CODE } from '@checkin/component-kit/sameName';
import type { Prisma } from '@/generated/prisma/client';
import { getServerSession } from 'next-auth/next';
import { expectAuditRow, auditJson } from '@/test-helpers/expectAuditRow';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { HOUSEHOLD_LEAD_NAME, householdWithLead } from '@/test-helpers/householdLead';

// Mock NextAuth
jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

describe('Admin Participants API Integration Tests', () => {
    let testAdminId: number;
    let testUserId: number;

    // Scoping membership deletes to exactly the households these
    // filters own (not a blanket deleteMany({})) matters: this suite runs
    // alongside ~285 other integration files sharing one DB per jest worker, and
    // an unscoped wipe of every Membership row would silently
    // corrupt their fixtures.
    //
    // Two scopes, matching the two lifetimes in this file: the admin/user
    // fixtures below are created once in beforeAll and must survive every
    // individual test, torn down only by afterAll; PER_TEST_EMAIL_FILTERS is
    // what individual tests create and afterEach must clean between tests
    // WITHOUT touching the persistent admin/user fixtures.
    const PERSISTENT_EMAIL_FILTERS = [{ email: { contains: 'participants-test' } }];
    const PER_TEST_EMAIL_FILTERS = [
        { email: { contains: 'new-child-participants-test' } },
        { email: { contains: 'new-lone-participants-test' } },
        { email: { contains: 'new-parent-participants-test' } },
        { email: { contains: 'edit-test-user' } },
        { email: 'updated-email@example.com' },
    ];

    /** Delete participants matching `filters`, their memberships, then sweep any household left empty. */
    async function wipe(filters: Prisma.PersonWhereInput[]) {
        const rows = await prisma.person.findMany({ where: { OR: filters }, select: { householdId: true } });
        const householdIds = [...new Set(rows.map((r) => r.householdId).filter((id): id is number => id != null))];
        if (householdIds.length) {
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
        }
        // A householdWithLead lead goes only when everyone else in their household does.
        const besideLead = { name: HOUSEHOLD_LEAD_NAME };
        await prisma.person.deleteMany({
            where: {
                OR: [
                    ...filters,
                    { ...besideLead, householdId: { in: householdIds }, household: { householdMembers: { every: { OR: [...filters, besideLead] } } } },
                ],
            },
        });
        // Only sweep households the deletion above emptied — a household this file
        // doesn't own could share a similar name (e.g. "Test Household"), and the
        // Participant->Household FK is RESTRICT.
        if (householdIds.length) {
            await prisma.household.deleteMany({ where: { id: { in: householdIds }, householdMembers: { none: {} } } });
        }
    }

    beforeAll(async () => {
        // Clean up any leaked state from a prior failed run.
        await wipe(PERSISTENT_EMAIL_FILTERS);

        // Setup mock database records
        const admin = await fixtureClient.person.create({
            data: { email: 'admin-participants-test@example.com', name: 'Admin Test', isSysadmin: true, isHouseholdLead: true, household: { create: { name: "Test HH" } } }
        });
        testAdminId = admin.id;

        const user = await fixtureClient.person.create({
            data: { email: 'user-participants-test@example.com', name: 'User Test', householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        testUserId = user.id;
    });

    afterAll(() => wipe(PERSISTENT_EMAIL_FILTERS));

    afterEach(() => wipe(PER_TEST_EMAIL_FILTERS));

    describe('POST /api/membership-ops/people', () => {
        it('should return 403 Forbidden for non-admin users', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({
                 user: { id: testUserId, isSysadmin: false, isBoardMember: false }
             });

             const req = new Request('http://localhost:4000/api/membership-ops/people', {
                 method: 'POST',
                 body: JSON.stringify({ name: 'Test', email: 'test@example.com' })
             });

             const res = await POST(req as unknown as Parameters<typeof POST>[0]);
             expect(res.status).toBe(403);
        });

        it('should return 400 Bad Request if no email, parentEmail, or householdId is provided', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: 'Test No Email' })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(400);
            
            const data = await res.json();
            expect(data.error).toContain('Email, Parent Email, or Household assignment is required');
        });

        it('should return 400 Bad Request if name is missing', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ email: 'new-lone-participants-test-noname@example.com' })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toMatch(/name/i);
        });

        it('should return 400 Bad Request if name is blank', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: '   ', email: 'new-lone-participants-test-blank@example.com' })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toMatch(/name/i);
        });

        it('trims leading/trailing whitespace from a submitted name', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: '  Trimmed Name  ', email: 'new-lone-participants-test-trim@example.com', over25: true })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.participant.name).toBe('Trimmed Name');
        });

        it('should return 400 Bad Request if email format is invalid', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: 'Test Invalid Email', email: 'invalid-email' })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(400);
            
            const data = await res.json();
            expect(data.error).toContain('Invalid email format');
        });

        it('should return 409 Conflict if participant with email already exists', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: 'Duplicate Email Test', email: 'admin-participants-test@example.com' })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(409);
            
            const data = await res.json();
            expect(data.error).toContain('already exists');
        });

        it('should create a lone participant and auto-generate a household for them', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: 'Lone Adult', email: 'new-lone-participants-test@example.com', over25: true })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.participant.email).toBe('new-lone-participants-test@example.com');

            // The API returns the participant created BEFORE the household is linked since it does not refetch
            // We should just verify it exists in the DB correctly
            const updatedParticipant = await prisma.person.findUnique({
                where: { id: data.participant.id }
            });
            expect(updatedParticipant?.householdId).not.toBeNull();
            // Verify the household was actually created
            const household = await prisma.household.findUnique({
                where: { id: updatedParticipant!.householdId! }
            });
            expect(household).toBeDefined();
            expect(household?.name).toBe('Adult Household');

            // Admin-created participants default to visitors (no membership)
            const membership = await prisma.orgMembership.findUnique({
                where: { householdId: updatedParticipant!.householdId! }
            });
            expect(membership).toBeNull();
        });

        it('should refuse a participant with neither a date of birth nor an over-25 declaration, creating nothing', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: 'Ageless Adult', email: 'new-ageless-participants-test@example.com' })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(400);
            expect((await res.json()).fields).toEqual(['dob']);
            expect(await prisma.person.findUnique({ where: { email: 'new-ageless-participants-test@example.com' } })).toBeNull();
        });

        it('should reject alreadyMember with 400 and create no participant or membership', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({
                    name: 'Paid Adult',
                    email: 'new-paid-participants-test@example.com',
                    alreadyMember: true
                })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(400);

            const created = await prisma.person.findUnique({
                where: { email: 'new-paid-participants-test@example.com' }
            });
            expect(created).toBeNull();
        });

        it('should create a child participant and auto-generate a parent and household if parentEmail does not exist', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({
                    name: 'Child User',
                    email: 'new-child-participants-test@example.com',
                    parentEmail: 'new-parent-participants-test@example.com',
                    parentName: 'New Parent',
                    parentOver25: true,
                    dob: '2015-01-01'
                })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.success).toBe(true);
            expect(data.participant.email).toBe('new-child-participants-test@example.com');
            expect(data.participant.householdId).not.toBeNull();

            // Verify the parent was created with the provided name
            const parent = await prisma.person.findUnique({
                where: { email: 'new-parent-participants-test@example.com' }
            });
            expect(parent).toBeDefined();
            expect(parent?.name).toBe('New Parent');
            expect(parent?.householdId).toBe(data.participant.householdId);
        });

        it('leaves no parent, household or audit row behind when the child cannot be saved', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });
            const auditRows = () => prisma.auditLog.count({ where: { actorId: testAdminId, tableName: 'Person' } });
            const auditedBefore = await auditRows();

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({
                    // Postgres text can't hold a NUL, so the child's insert fails after the parent's.
                    name: 'Child\u0000 User',
                    email: 'new-child-participants-test@example.com',
                    parentEmail: 'new-parent-participants-test@example.com',
                    parentName: 'Parent Rollbackparticipantstest',
                    parentOver25: true,
                    dob: '2015-01-01'
                })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(500);
            expect(await prisma.person.count({ where: { OR: PER_TEST_EMAIL_FILTERS } })).toBe(0);
            expect(await prisma.household.count({ where: { name: { contains: 'Rollbackparticipantstest' } } })).toBe(0);
            expect(await auditRows()).toBe(auditedBefore);
        });

        it('should reject creating a child with parentEmail but no parentName when parent does not exist', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const req = new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({
                    name: 'Child User',
                    email: 'reject-child-participants-test@example.com',
                    parentEmail: 'reject-parent-participants-test@example.com',
                    dob: '2015-01-01'
                })
            });

            const res = await POST(req as unknown as Parameters<typeof POST>[0]);
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toMatch(/parent name/i);
        });

        describe('adding into an existing household', () => {
            let householdId: number;

            beforeEach(async () => {
                (getServerSession as jest.Mock).mockResolvedValue({
                    user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
                });
                householdId = (await prisma.household.create({ data: { name: 'Lead Check Participants Test' } })).id;
            });

            afterEach(async () => {
                await prisma.emergencyContact.deleteMany({ where: { householdId } });
                await wipe([{ householdId }]);
                await prisma.household.deleteMany({ where: { id: householdId } });
            });

            const add = () => POST(new Request('http://localhost:4000/api/membership-ops/people', {
                method: 'POST',
                body: JSON.stringify({ name: 'Joining Adult', email: 'new-lone-participants-test-join@example.com', over25: true, householdId })
            }) as unknown as Parameters<typeof POST>[0]);

            it('refuses an add into an empty household -> 409, creating no one', async () => {
                const res = await add();
                expect(res.status).toBe(409);
                expect((await res.json()).error).toMatch(/has no lead/);
                expect(await prisma.person.findUnique({ where: { email: 'new-lone-participants-test-join@example.com' } })).toBeNull();
            });

            it('adds a person to a household that has a lead', async () => {
                await fixtureClient.person.create({ data: { email: 'new-lone-participants-test-lead@example.com', name: 'Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId } });

                const res = await add();
                expect(res.status).toBe(200);
                const added = await prisma.person.findUnique({ where: { email: 'new-lone-participants-test-join@example.com' } });
                expect(added?.householdId).toBe(householdId);
                expect(added?.isHouseholdLead).toBe(false);
            });

            describe('a name already in the household', () => {
                const post = (body: Record<string, unknown>) => POST(new Request('http://localhost:4000/api/membership-ops/people', {
                    method: 'POST',
                    body: JSON.stringify({ name: 'Repeat Kid', dob: '2015-01-01', ...body }),
                }) as unknown as Parameters<typeof POST>[0]);
                const kidsIn = (id: number) => prisma.person.count({ where: { householdId: id, name: 'Repeat Kid' } });

                beforeEach(() => fixtureClient.person.create({ data: { email: 'new-parent-participants-test-lead@example.com', name: 'Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId } }));

                async function expectAsked(res: Response) {
                    expect(res.status).toBe(409);
                    const body = await res.json();
                    expect(body.code).toBe(SAME_NAME_CODE);
                    expect(body.error).toContain('Repeat Kid (#');
                }

                it.each([
                    ['the household', () => ({ householdId })],
                    ["the email of a parent on file", () => ({ parentEmail: 'new-parent-participants-test-lead@example.com' })],
                ])('refuses a repeat of a saved child given %s, then adds a second one when told to go ahead', async (_given, joins) => {
                    expect((await post(joins())).status).toBe(200);

                    await expectAsked(await post({ ...joins(), name: ' repeat   KID ' }));
                    expect(await kidsIn(householdId)).toBe(1);

                    expect((await post({ ...joins(), acknowledgeSameName: true })).status).toBe(200);
                    expect(await kidsIn(householdId)).toBe(2);
                });

                it('refuses a repeat of a saved new parent and child', async () => {
                    const both = { parentEmail: 'new-parent-participants-test-repeat@example.com', parentName: 'Repeat Parent', parentOver25: true };
                    const first = await post(both);
                    expect(first.status).toBe(200);
                    const { participant } = await first.json();
                    try {
                        await expectAsked(await post(both));
                        expect(await prisma.person.count({ where: { householdId: participant.householdId } })).toBe(2);
                    } finally {
                        await wipe([{ householdId: participant.householdId }]);
                    }
                });

                it('adds one child of two saves at the same moment, and refuses the other', async () => {
                    const results = await Promise.all([post({ householdId }), post({ householdId })]);

                    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
                    expect(await kidsIn(householdId)).toBe(1);
                });

                it('gives no warning for the same name in another household', async () => {
                    const other = await householdWithLead(fixtureClient, { name: 'Other Participants Test' }, { name: 'Repeat Kid' });
                    try {
                        expect((await post({ householdId })).status).toBe(200);
                    } finally {
                        await wipe([{ householdId: other }]);
                    }
                });
            });

            describe('the household emergency contacts', () => {
                beforeEach(() => fixtureClient.person.create({ data: { email: 'new-lone-participants-test-lead@example.com', name: 'Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId } }));

                it('marks a contact who is the added person invalid and returns the warning', async () => {
                    const contact = await prisma.emergencyContact.create({
                        data: { householdId, name: 'Contact Elsewhere', phone: '555-0100', phoneDigits: '5550100', email: 'new-lone-participants-test-join@example.com', priority: 0 },
                    });

                    const res = await add();
                    expect(res.status).toBe(200);
                    const added = await prisma.person.findUnique({ where: { email: 'new-lone-participants-test-join@example.com' } });
                    const { warning } = await res.json();
                    expect(warning).toEqual(expect.objectContaining({ code: 'EMERGENCY_CONTACT_CONFLICT', householdId, conflictedContactIds: [contact.id], hasValidContact: false }));
                    expect((await prisma.emergencyContact.findUnique({ where: { id: contact.id } }))?.conflictParticipantId).toBe(added?.id);
                });

                it('returns no warning and leaves a contact who is not the added person valid', async () => {
                    const contact = await prisma.emergencyContact.create({
                        data: { householdId, name: 'Someone Else', phone: '555-0101', phoneDigits: '5550101', email: 'someone-else-participants-test@example.com', priority: 0 },
                    });

                    const res = await add();
                    expect(res.status).toBe(200);
                    expect((await res.json()).warning).toBeNull();
                    expect((await prisma.emergencyContact.findUnique({ where: { id: contact.id } }))?.conflictParticipantId).toBeNull();
                });
            });
        });
    });

    describe('PUT /api/membership-ops/people/[id]', () => {
        it('should return 403 Forbidden for non-admin users', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({
                 user: { id: testUserId, isSysadmin: false, isBoardMember: false }
             });

             const req = new Request(`http://localhost:4000/api/membership-ops/people/${testUserId}`, {
                 method: 'PUT',
                 body: JSON.stringify({ name: 'Hacked Name' })
             });

             const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: testUserId.toString() }) });
             expect(res.status).toBe(403);
        });

        it('should successfully update a participant name, email, and phone', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: true }
            });

            // Create a disposable user just for this edit test
            const editUser = await fixtureClient.person.create({
                data: { email: 'edit-test-user@example.com', name: 'Original Name', isHouseholdLead: true, household: { create: { name: "Test HH" } } }
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${editUser.id}`, {
                method: 'PUT',
                body: JSON.stringify({ name: 'Updated Name', email: 'updated-email@example.com', emailChangeReason: 'New address', phone: '5551234567' })
            });

            const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: editUser.id.toString() }) });
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.participant.name).toBe('Updated Name');
            expect(data.participant.email).toBe('updated-email@example.com');
            // The route formats via formatPhone() before saving (dashed, not raw digits).
            expect(data.participant.phone).toBe('555-123-4567');

            // Verify the DB actually saved it
            const dbCheck = await prisma.person.findUnique({ where: { id: editUser.id } });
            expect(dbCheck?.name).toBe('Updated Name');
            expect(dbCheck?.phone).toBe('555-123-4567');

            // PII edits MUST leave an audit trail naming the acting admin and the
            // before/after of the field — a regression dropping the actor or the
            // log fails right here.
            const log = await expectAuditRow(prisma, { action: 'EDIT', tableName: 'Person', affectedEntityId: editUser.id });
            expect(log.actorId).toBe(testAdminId);
            expect(auditJson(log.oldData).name).toBe('Original Name');
            expect(auditJson(log.newData).name).toBe('Updated Name');

            // Cleanup is handled by afterEach
        });

        it('rejects blanking a participant name via PUT and leaves the stored name alone', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const editUser = await fixtureClient.person.create({
                data: { email: 'edit-test-user-blank@example.com', name: 'Keep This Name', isHouseholdLead: true, household: { create: { name: "Test HH" } } }
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${editUser.id}`, {
                method: 'PUT',
                body: JSON.stringify({ name: '   ' })
            });

            const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: editUser.id.toString() }) });
            expect(res.status).toBe(400);

            const dbCheck = await prisma.person.findUnique({ where: { id: editUser.id } });
            expect(dbCheck?.name).toBe('Keep This Name');
        });

        it.each([
            ['a phone number that is not one', { phone: '12345' }],
            ['a nickname that is not text', { nickname: ['Al'] }],
        ])('refuses %s whole, saving nothing sent with it', async (_case, bad) => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: testAdminId, isSysadmin: true, isBoardMember: false } });
            const person = await fixtureClient.person.create({
                data: { email: 'edit-test-user-refused@example.com', name: 'Before Edit', nickname: 'Bee', phone: '555-123-4567', isHouseholdLead: true, household: { create: { name: "Test HH" } } }
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${person.id}`, { method: 'PUT', body: JSON.stringify({ name: 'After Edit', ...bad }) });
            const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: String(person.id) }) });
            expect(res.status).toBe(400);

            expect(await prisma.person.findUnique({ where: { id: person.id }, select: { name: true, nickname: true, phone: true } }))
                .toEqual({ name: 'Before Edit', nickname: 'Bee', phone: '555-123-4567' });
        });

        it('sets the over-25 declaration on a person with no date of birth', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const adult = await fixtureClient.person.create({
                data: { email: 'edit-test-user-nodob@example.com', name: 'Adult No DOB', isHouseholdLead: true, household: { create: { name: "Test HH" } } },
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${adult.id}`, {
                method: 'PUT',
                body: JSON.stringify({ isDeclaredAdult: true })
            });

            const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: adult.id.toString() }) });
            expect(res.status).toBe(200);

            const dbCheck = await prisma.person.findUnique({ where: { id: adult.id } });
            expect(dbCheck?.isDeclaredAdult).toBe(true);
        });

        it('drops the over-25 declaration when the person has a date of birth on file', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            // A 12-year-old already carrying a stale flag. The edit form resubmits the whole
            // record, so an unrelated name edit must still save AND heal the pair — a
            // declared-adult flag here would make them match the adults filter in
            // /api/people/search and count as a supervising adult in the safety calc.
            const youth = await fixtureClient.person.create({
                data: {
                    email: 'edit-test-user-dob@example.com',
                    name: 'Youth With DOB',
                    dateOfBirth: new Date(Date.UTC(2014, 0, 15)),
                    isDeclaredAdult: true,
                    householdId: await householdWithLead(fixtureClient, { name: "Test HH" }),
                },
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${youth.id}`, {
                method: 'PUT',
                body: JSON.stringify({ name: 'Youth Renamed', isDeclaredAdult: true })
            });

            const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: youth.id.toString() }) });
            expect(res.status).toBe(200);

            const dbCheck = await prisma.person.findUnique({ where: { id: youth.id } });
            expect(dbCheck?.name).toBe('Youth Renamed');
            expect(dbCheck?.isDeclaredAdult).toBe(false);
            // The DOB is the authoritative value — dropping the flag must not clear it.
            expect(dbCheck?.dateOfBirth).toEqual(new Date(Date.UTC(2014, 0, 15)));
        });

        it('refuses clearing the over-25 declaration on a person with no date of birth', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const adult = await fixtureClient.person.create({
                data: { email: 'edit-test-user-declared@example.com', name: 'Declared Adult', isDeclaredAdult: true, isHouseholdLead: true, household: { create: { name: "Test HH" } } },
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${adult.id}`, {
                method: 'PUT',
                body: JSON.stringify({ name: 'Declared Adult', isDeclaredAdult: false })
            });

            const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: adult.id.toString() }) });
            expect(res.status).toBe(400);
            expect((await prisma.person.findUnique({ where: { id: adult.id } }))?.isDeclaredAdult).toBe(true);
        });

        it('allows clearing the over-25 declaration on a person with a date of birth', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: testAdminId, isSysadmin: true, isBoardMember: false }
            });

            const youth = await fixtureClient.person.create({
                data: {
                    email: 'edit-test-user-dob@example.com',
                    name: 'Youth With DOB',
                    dateOfBirth: new Date(Date.UTC(2014, 0, 15)),
                    isDeclaredAdult: true,
                    householdId: await householdWithLead(fixtureClient, { name: "Test HH" }),
                },
            });

            const req = new Request(`http://localhost:4000/api/membership-ops/people/${youth.id}`, {
                method: 'PUT',
                body: JSON.stringify({ isDeclaredAdult: false })
            });

            const res = await PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: youth.id.toString() }) });
            expect(res.status).toBe(200);

            const dbCheck = await prisma.person.findUnique({ where: { id: youth.id } });
            expect(dbCheck?.isDeclaredAdult).toBe(false);
        });

        describe('a dateOfBirth in the body is not written', () => {
            const storedDob = new Date(Date.UTC(2010, 5, 1));

            function putAsBoard(id: number, body: Record<string, unknown>) {
                (getServerSession as jest.Mock).mockResolvedValue({
                    user: { id: testAdminId, isSysadmin: true, isBoardMember: true }
                });
                const req = new Request(`http://localhost:4000/api/membership-ops/people/${id}`, {
                    method: 'PUT',
                    body: JSON.stringify(body)
                });
                return PUT(req as unknown as Parameters<typeof PUT>[0], { params: Promise.resolve({ id: id.toString() }) });
            }

            it('saves the name beside it and leaves the stored date of birth', async () => {
                const person = await fixtureClient.person.create({
                    data: { email: 'edit-test-user-dobput@example.com', name: 'Dob Kept', dateOfBirth: storedDob, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) },
                });

                const res = await putAsBoard(person.id, { name: 'Dob Kept Renamed', dateOfBirth: '1990-01-01' });
                expect(res.status).toBe(200);

                const dbCheck = await prisma.person.findUnique({ where: { id: person.id } });
                expect(dbCheck?.name).toBe('Dob Kept Renamed');
                expect(dbCheck?.dateOfBirth).toEqual(storedDob);
            });

            it('answers 400 when it is the only field and leaves the stored date of birth', async () => {
                const person = await fixtureClient.person.create({
                    data: { email: 'edit-test-user-dobonly@example.com', name: 'Dob Only', dateOfBirth: storedDob, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) },
                });

                const res = await putAsBoard(person.id, { dateOfBirth: '1990-01-01' });
                expect(res.status).toBe(400);
                expect((await res.json()).error).toBe('No fields to update provided');

                const dbCheck = await prisma.person.findUnique({ where: { id: person.id } });
                expect(dbCheck?.dateOfBirth).toEqual(storedDob);
            });
        });
    });
});
