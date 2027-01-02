/**
 * @jest-environment node
 */
/**
 * Integration tests for GET /api/nav/todo-counts.
 *
 * Verifies the guiding rule of the nav badges: a count only includes items the
 * *viewer can resolve*. Member counts are scoped to the caller's household and
 * exclude reviewer/board states; the admin block appears only for board/isSysadmin
 * and tallies the board's own queue. The board's only actionable membership
 * state is BLOCKED — the background-check review states (PENDING_BG_REVIEW /
 * RENEWAL_PENDING_BG) are reviewer (RBAC) work and must NOT count for the board.
 */

import { GET } from '@/app/api/nav/todo-counts/route';
import { GET as PROGRAM_GET } from '@/app/api/programs/[id]/route';
import prisma from '@/lib/prisma';
import type { Prisma } from '@/generated/prisma/client';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { getCronJobStatuses } from '@/lib/cronRuns';
import { PROBLEMS_COUNT_TTL_MS } from '@/lib/problems';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { createFixtureLeader, deleteFixtureLeader } from '@/test-helpers/programLeader';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';
jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

const TAG = 'nav-todo-counts-test';

describe('Nav todo-counts API', () => {
    let leadId: number;
    let secondMemberId: number;
    let boardId: number;
    let programLeaderId: number;
    let householdAId: number;
    let householdBId: number;
    let orgMembershipId: number;
    let program1Id: number;
    let program2Id: number;
    let ledProgramId: number;
    let pendingEventId: number;
    let confirmedEventId: number;
    let futureEventId: number;
    const trustedAdultIds: number[] = [];

    const daysFromNow = (n: number) => {
        const d = new Date();
        d.setUTCDate(d.getUTCDate() + n);
        return d;
    };

    beforeAll(async () => {
        // Household A: a lead with a full slate of *member-actionable* todos, plus
        // one reviewer-owned membership state that must NOT count for the member.
        const lead = await fixtureClient.person.create({
            data: { email: `lead-${TAG}@example.com`, name: 'Lead A', dateOfBirth: new Date('1985-01-01'), phone: '555-0001', isHouseholdLead: true, household: { create: { name: "Test HH" } } },
        });
        leadId = lead.id;
        householdAId = lead.householdId;

        const second = await fixtureClient.person.create({
            data: { email: `member2-${TAG}@example.com`, name: 'Member A2', dateOfBirth: new Date('1987-01-01'), householdId: householdAId },
        });
        secondMemberId = second.id;

        // Membership with one member-actionable process (PENDING_PAYMENT) and one
        // reviewer-owned process (PENDING_BG_REVIEW).
        const membership = await fixtureClient.orgMembership.create({
            data: { memberSince: new Date("2026-01-01"), householdId: householdAId, status: 'ACTIVE' },
        });
        orgMembershipId = membership.id;
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date() } });
        // Reviewer-owned state, kind RENEWAL (not INITIAL) so it doesn't collide with
        // the membership_one_inflight_initial partial unique index above — a
        // membership can hold only one in-flight INITIAL process at a time.
        await prisma.orgMembershipProcess.create({ data: { orgMembershipId, kind: 'RENEWAL', membershipYear: TEST_MEMBERSHIP_YEAR, status: 'RENEWAL_PENDING_BG' } });

        // Trusted adults for the lead: one awaiting subject action, one approved and
        // expiring within the warn window.
        const slAction = await prisma.trustedAdult.create({
            data: {
                householdId: householdAId,
                trustedAdultName: 'Counterparty One',
                trustedAdultEmail: 'one@example.com',
                familyContext: 'needs info',
                disclosedById: leadId,
                reviews: { create: { householdId: householdAId, kind: 'INITIAL', status: 'PENDING_SUBJECT_ACTION' } },
            },
        });
        const slExpiring = await prisma.trustedAdult.create({
            data: {
                householdId: householdAId,
                trustedAdultName: 'Counterparty Two',
                trustedAdultEmail: 'two@example.com',
                familyContext: 'expiring soon',
                disclosedById: leadId,
                reviews: { create: { householdId: householdAId, kind: 'INITIAL', status: 'APPROVED', sharedNote: 'note', effectiveFrom: daysFromNow(-355), reviewBy: daysFromNow(10) } },
            },
        });
        // One awaiting board review — the board's own queue item.
        const slPending = await prisma.trustedAdult.create({
            data: {
                householdId: householdAId,
                trustedAdultName: 'Counterparty Three',
                trustedAdultEmail: 'three@example.com',
                familyContext: 'pending board review',
                disclosedById: leadId,
                reviews: { create: { householdId: householdAId, kind: 'INITIAL', status: 'PENDING_BOARD_REVIEW' } },
            },
        });
        trustedAdultIds.push(slAction.id, slExpiring.id, slPending.id);

        // Two pending program enrollments for household members. One has a payment
        // plan requested (finance's approval queue), one does not.
        programLeaderId = await createFixtureLeader(fixtureClient, `Leader ${TAG}`);
        const program1 = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Prog1 ${TAG}`) } });
        const program2 = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Prog2 ${TAG}`) } });
        program1Id = program1.id;
        program2Id = program2.id;
        await fixtureClient.programParticipant.create({ data: { programId: program1Id, personId: leadId, status: 'PENDING' } });
        // A genuine held scholarship request (held seat) — the paymentPlanPending badge
        // counts only these, mirroring the scholarship-queue filter (held != null).
        await fixtureClient.programParticipant.create({ data: { programId: program2Id, personId: secondMemberId, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', inventoryHeldAt: new Date() } });

        // The lead also *runs* a program (leadMentorId). Three events: one ended
        // and unconfirmed (the inbox item), one ended but already confirmed, one
        // still in the future. Only the first should surface in the lead bucket.
        const ledProgram = await prisma.program.create({ data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Led ${TAG}`), leadMentorId: leadId } });
        ledProgramId = ledProgram.id;
        const pendingEvent = await prisma.event.create({
            data: { programId: ledProgramId, name: `Pending ${TAG}`, startAt: daysFromNow(-1), endAt: daysFromNow(-1) },
        });
        pendingEventId = pendingEvent.id;
        const confirmedEvent = await prisma.event.create({
            data: { programId: ledProgramId, name: `Confirmed ${TAG}`, startAt: daysFromNow(-2), endAt: daysFromNow(-2), attendanceConfirmedAt: new Date() },
        });
        confirmedEventId = confirmedEvent.id;
        const futureEvent = await prisma.event.create({
            data: { programId: ledProgramId, name: `Future ${TAG}`, startAt: daysFromNow(3), endAt: daysFromNow(3) },
        });
        futureEventId = futureEvent.id;

        // Household B: a board member with no household todos of their own.
        const board = await fixtureClient.person.create({
            data: { email: `board-${TAG}@example.com`, name: 'Board B', dateOfBirth: new Date('1980-01-01'), phone: '555-0000', isBoardMember: true, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) },
        });
        boardId = board.id;
        householdBId = board.householdId;
    });

    afterAll(async () => {
        await prisma.trustedAdultReview.deleteMany({ where: { trustedAdultId: { in: trustedAdultIds } } });
        await prisma.trustedAdult.deleteMany({ where: { id: { in: trustedAdultIds } } });
        await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: [program1Id, program2Id] } } });
        await prisma.event.deleteMany({ where: { id: { in: [pendingEventId, confirmedEventId, futureEventId] } } });
        await prisma.program.deleteMany({ where: { id: { in: [program1Id, program2Id, ledProgramId] } } });
        await deleteProcessesWithDependents(fixtureClient, { where: { orgMembershipId } });
        await deleteMembershipsWithDependents(fixtureClient, { id: orgMembershipId });
        await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { id: { in: [leadId, secondMemberId, boardId] } } } } } });
        await prisma.household.deleteMany({ where: { id: { in: [householdAId, householdBId] } } });
        await deleteFixtureLeader(fixtureClient, programLeaderId);
    });

    const callAs = async (user: object | null) => {
        (getServerSession as jest.Mock).mockResolvedValue(user === null ? null : { user });
        const req = new Request('http://localhost:4000/api/nav/todo-counts', { method: 'GET' });
        return GET(req as unknown as import('next/server').NextRequest);
    };

    it('returns 401 without a session', async () => {
        const res = await callAs(null);
        expect(res.status).toBe(401);
    });

    it('sums only member-actionable household todos and excludes board-owned states', async () => {
        const res = await callAs({ id: leadId, householdId: householdAId });
        expect(res.status).toBe(200);
        const data = await res.json();
        // emergency contact (1) + missing address (1) + PENDING_PAYMENT (1)
        // + PENDING_SUBJECT_ACTION (1) + expiring trusted adult (1) = 5.
        // RENEWAL_PENDING_BG is reviewer-owned → excluded.
        expect(data.member.household).toHaveLength(5);
        // program1 is unpaid PENDING (household-actionable); program2's payment plan
        // is awaiting finance approval → gray count, not a todo.
        expect(data.member.programs).toHaveLength(1);
        expect(data.member.programs[0]).toEqual(expect.objectContaining({ key: `program-${program1Id}` }));
        expect(data.member.programsAwaitingFinance).toBe(1);
        // Items carry a label + a deep link so the UI can show *what* is due.
        expect(data.member.household).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ label: 'Pay your membership fee', href: '/membership' }),
                expect.objectContaining({ key: 'household-address', href: '/my-household' }),
            ]),
        );
    });

    it('drops the membership-fee todo while its payment-plan request awaits a decision', async () => {
        const process = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { orgMembershipId, status: 'PENDING_PAYMENT' } });
        await prisma.orgMembershipProcess.update({ where: { id: process.id }, data: { isPaymentPlanRequested: true } });
        try {
            const data = await (await callAs({ id: leadId, householdId: householdAId })).json();
            expect(data.member.household).not.toEqual(
                expect.arrayContaining([expect.objectContaining({ label: 'Pay your membership fee' })]),
            );
            expect(data.member.household).toHaveLength(4);
        } finally {
            await prisma.orgMembershipProcess.update({ where: { id: process.id }, data: { isPaymentPlanRequested: false } });
        }
    });

    // Unpaid enrollments are payment status: only the adult household lead (per
    // the DB, whatever the session claims) gets those items.
    it('gives a non-lead adult member no payment items, even with a stale lead claim', async () => {
        const data = await (await callAs({ id: secondMemberId, householdId: householdAId, householdLead: true, ageBand: 'adult' })).json();
        expect(data.member.programs).toHaveLength(0);
        expect(data.member.programsAwaitingFinance).toBe(0);
    });

    it('gives a non-lead member no trusted-adult items, which only a lead can act on', async () => {
        const trusted = async (id: number) => {
            const data = await (await callAs({ id, householdId: householdAId })).json();
            return data.member.household.filter((t: { href: string }) => t.href === '/trusted-adults');
        };
        expect(await trusted(leadId)).toHaveLength(2);
        expect(await trusted(secondMemberId)).toHaveLength(0);
    });

    it('gives a youth household member no payment items', async () => {
        const youth = await fixtureClient.person.create({
            data: { email: `youth-${TAG}@example.com`, name: 'Youth A3', dateOfBirth: new Date('2014-01-01'), householdId: householdAId },
        });
        try {
            const data = await (await callAs({ id: youth.id, householdId: householdAId, ageBand: 'youth' })).json();
            expect(data.member.programs).toHaveLength(0);
            expect(data.member.programsAwaitingFinance).toBe(0);
        } finally {
            await prisma.person.delete({ where: { id: youth.id } });
        }
    });

    // A household that renewed a trusted adult early carries a stale
    // in-window approval PLUS a live renewal that outlives it. "Expiring" is per adult on
    // the current authorization, so this adds NO "Renew an expiring trusted adult" todo —
    // the household kept its 5, not 6.
    it('does not add an expiring-trusted-adult todo for an adult with a live renewal', async () => {
        const renewed = await prisma.trustedAdult.create({
            data: {
                householdId: householdAId,
                trustedAdultName: 'Renewed Early',
                trustedAdultEmail: 'renewed@example.com',
                familyContext: 'renewed early',
                disclosedById: leadId,
                reviews: {
                    create: [
                        { householdId: householdAId, kind: 'INITIAL', status: 'APPROVED', sharedNote: 'note', effectiveFrom: daysFromNow(-355), reviewBy: daysFromNow(10) },
                        { householdId: householdAId, kind: 'RENEWAL', status: 'APPROVED', sharedNote: 'note', effectiveFrom: daysFromNow(0), reviewBy: daysFromNow(300) },
                    ],
                },
            },
        });
        try {
            const res = await callAs({ id: leadId, householdId: householdAId });
            const data = await res.json();
            const expiring = data.member.household.filter((t: { label: string }) => t.label === 'Renew an expiring trusted adult');
            // Only slExpiring's genuinely-expiring adult, not the renewed one.
            expect(expiring).toHaveLength(1);
        } finally {
            await prisma.trustedAdultReview.deleteMany({ where: { trustedAdultId: renewed.id } });
            await prisma.trustedAdult.delete({ where: { id: renewed.id } });
        }
    });

    it('drops the address todo once the household has a full valid address', async () => {
        await prisma.household.update({
            where: { id: householdAId },
            data: { line1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701' },
        });
        try {
            const res = await callAs({ id: leadId, householdId: householdAId });
            const data = await res.json();
            expect(data.member.household).not.toEqual(
                expect.arrayContaining([expect.objectContaining({ key: 'household-address' })]),
            );
        } finally {
            await prisma.household.update({
                where: { id: householdAId },
                data: { line1: null, city: null, state: null, postalCode: null },
            });
        }
    });

    it('keeps the emergency-contact todo while the only contact matches a member, and drops it for a valid one', async () => {
        const hasContactTodo = async () => {
            const data = await (await callAs({ id: leadId, householdId: householdAId })).json();
            return data.member.household.some((t: { key: string; label: string }) =>
                t.key === 'emergency-contact' && t.label === 'Add a household emergency contact');
        };
        try {
            await prisma.emergencyContact.create({
                data: { householdId: householdAId, name: 'Member A2', phone: '555-0102', phoneDigits: '5550102', conflictParticipantId: secondMemberId, conflictedAt: new Date() },
            });
            expect(await hasContactTodo()).toBe(true);

            await prisma.emergencyContact.create({
                data: { householdId: householdAId, name: `Neighbour ${TAG}`, phone: '555-0199', phoneDigits: '5550199' },
            });
            expect(await hasContactTodo()).toBe(false);
        } finally {
            await prisma.emergencyContact.deleteMany({ where: { householdId: householdAId } });
        }
    });

    it('surfaces a lead bucket with only ended-and-unconfirmed attendance', async () => {
        const res = await callAs({ id: leadId, householdId: householdAId });
        const data = await res.json();
        expect(data.lead).toBeDefined();
        const led = data.lead.programs.find((p: { id: number }) => p.id === ledProgramId);
        expect(led).toBeDefined();
        // Only the ended-unconfirmed event — confirmed and future events excluded.
        expect(led.pending).toHaveLength(1);
        expect(led.pending[0]).toEqual(
            expect.objectContaining({ href: `/program-ops/sessions/${pendingEventId}?from=programs-i-lead` }),
        );
    });

    it('gives the lead the total the program page shows, with unpaid and reserved places in it', async () => {
        const statuses = ['ACTIVE', 'ACTIVE', 'PENDING', 'RESERVED', 'WITHDRAWN'] as const;
        const people: number[] = [];
        for (const [i, status] of statuses.entries()) {
            const person = await fixtureClient.person.create({ data: { name: `Place ${i} ${TAG}`, dateOfBirth: new Date('2012-01-01'), householdId: householdAId } });
            people.push(person.id);
            await fixtureClient.programParticipant.create({
                data: {
                    programId: ledProgramId, personId: person.id, status,
                    pendingSince: status === 'PENDING' ? new Date() : null,
                    ...(status === 'RESERVED' && { reservedAt: new Date() }),
                    ...(status === 'WITHDRAWN' && { endedAt: new Date() }),
                },
            });
        }
        try {
            const data = await (await callAs({ id: leadId, householdId: householdAId })).json();
            const led = data.lead.programs.find((p: { id: number }) => p.id === ledProgramId);
            expect(led).toMatchObject({ totalEnrolled: 4, unpaid: 1, reserved: 1 });

            const page = await PROGRAM_GET(
                new Request(`http://localhost:4000/api/programs/${ledProgramId}`) as unknown as import('next/server').NextRequest,
                { params: Promise.resolve({ id: String(ledProgramId) }) },
            );
            expect((await page.json())._count.participants).toBe(led.totalEnrolled);
        } finally {
            await fixtureClient.programParticipant.deleteMany({ where: { programId: ledProgramId } });
            await prisma.person.deleteMany({ where: { id: { in: people } } });
        }
    });

    it('counts a running members-only program only for a viewer who can see it', async () => {
        const outsiderHouseholdId = await householdWithLead(fixtureClient, { name: 'Test HH' });
        const outsider = await fixtureClient.person.create({ data: { name: `Outsider ${TAG}`, dateOfBirth: new Date('1985-01-01'), householdId: outsiderHouseholdId } });
        const activeFor = async (user: object): Promise<number> => (await (await callAs(user)).json()).activePrograms;
        const viewers = [
            { id: outsider.id, householdId: outsiderHouseholdId },
            { id: leadId, householdId: householdAId },
            { id: boardId, householdId: householdBId, isBoardMember: true },
        ];
        const counts = async () => [await activeFor(viewers[0]), await activeFor(viewers[1]), await activeFor(viewers[2])];
        const before = await counts();
        const program = await prisma.program.create({
            data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), phase: 'RUNNING', orgMemberOnly: true, ...fixtureProgramName(`Members ${TAG}`) },
        });
        try {
            expect(await counts()).toEqual([before[0], before[1] + 1, before[2] + 1]);
            await prisma.program.update({ where: { id: program.id }, data: { publiclyVisible: true } });
            expect(await counts()).toEqual(before.map((n) => n + 1));
        } finally {
            await prisma.program.delete({ where: { id: program.id } });
            await prisma.person.deleteMany({ where: { householdId: outsiderHouseholdId } });
            await prisma.household.delete({ where: { id: outsiderHouseholdId } });
        }
    });

    it('omits the lead bucket for a caller who leads no program', async () => {
        const res = await callAs({ id: secondMemberId, householdId: householdAId });
        const data = await res.json();
        expect(data.lead).toBeUndefined();
    });

    it('omits the admin block for a non-admin caller', async () => {
        const res = await callAs({ id: leadId, householdId: householdAId });
        const data = await res.json();
        expect(data.admin).toBeUndefined();
    });

    it('surfaces a household todo for a member with no DoB and no 25+ declaration', async () => {
        const noAge = await fixtureClient.person.create({
            data: { name: 'No Age M', householdId: householdAId },
        });
        try {
            const res = await callAs({ id: leadId, householdId: householdAId });
            const data = await res.json();
            expect(data.member.household).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ key: `member-age-${noAge.id}`, label: 'Add a date of birth for No Age M', href: '/my-household' }),
                ]),
            );
        } finally {
            await prisma.person.delete({ where: { id: noAge.id } });
        }
    });

    it('returns the board queue for a board member and no false household todos', async () => {
        const res = await callAs({ id: boardId, householdId: householdBId, isBoardMember: true });
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.member.household).toHaveLength(0);
        expect(data.member.programs).toHaveLength(0);
        expect(data.admin).toBeDefined();
        // Global queues may hold other rows; assert our injected items are included.
        // membership = BLOCKED only (see delta test below); the seeded PENDING_BG_REVIEW
        // is reviewer work and does not count, so just assert it's a number.
        expect(typeof data.admin.membership).toBe('number');
        expect(data.admin.trustedAdults).toBeGreaterThanOrEqual(1); // the PENDING_BOARD_REVIEW review
        expect(typeof data.admin.unclaimedHouseholds).toBe('number'); // households with an unclaimed account
    });

    it('zeroes the payment-problems count for a finance sysadmin who is not on the Board', async () => {
        const problem = await prisma.paymentException.create({ data: { kind: 'ACTIVE_WITHOUT_PAYMENT', evidence: TAG } });
        try {
            const board = await (await callAs({ id: boardId, householdId: householdBId, isBoardMember: true })).json();
            expect(board.admin.openPaymentExceptions).toBeGreaterThanOrEqual(1);

            const res = await callAs({ id: leadId, householdId: householdAId, isSysadmin: true, isFinance: true });
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.admin).toBeDefined();
            expect(data.admin.openPaymentExceptions).toBe(0);
            expect(data.finance).toBeDefined(); // finance still gets its own queue
        } finally {
            await prisma.paymentException.delete({ where: { id: problem.id } });
        }
    });

    it('gives the payment-plan queue to finance, not to a Board member who is not finance', async () => {
        const board = await (await callAs({ id: boardId, householdId: householdBId, isBoardMember: true })).json();
        expect(board.finance).toBeUndefined();
        const finance = await (await callAs({ id: boardId, householdId: householdBId, isFinance: true })).json();
        expect(finance.finance.paymentPlanPending).toBeGreaterThanOrEqual(1); // payment-plan requested
        expect(typeof finance.finance.membershipPaymentPlanPending).toBe('number');
    });

    it('counts BLOCKED for the board but not the reviewer-owned review states', async () => {
        const boardMembershipCount = async () => {
            const res = await callAs({ id: boardId, householdId: householdBId, isBoardMember: true });
            const data = await res.json();
            return data.admin.membership as number;
        };
        const before = await boardMembershipCount();

        // Reviewer (RBAC) work — surfaced by the reviewer queue count, not the
        // board badge. Adding these must NOT move the board count. Anchored to a fresh
        // membership (householdB's first) rather than the shared
        // `orgMembershipId` — that one already holds an in-flight INITIAL and an in-flight
        // RENEWAL process from beforeAll, and membership_one_inflight_initial /
        // membership_one_inflight_renewal each allow only one per membership.
        const reviewerMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: householdBId, status: 'ACTIVE' } });
        const reviewerProcs = await prisma.$transaction([
            prisma.orgMembershipProcess.create({ data: { orgMembershipId: reviewerMembership.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, status: 'PENDING_BG_REVIEW', contractSignedAt: new Date() } }),
            prisma.orgMembershipProcess.create({ data: { orgMembershipId: reviewerMembership.id, kind: 'RENEWAL', membershipYear: TEST_MEMBERSHIP_YEAR, status: 'RENEWAL_PENDING_BG' } }),
        ]);
        expect(await boardMembershipCount()).toBe(before);

        // BLOCKED is the board's one actionable state (override/reset) → +1.
        const blocked = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'BLOCKED') } });
        expect(await boardMembershipCount()).toBe(before + 1);

        await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: [...reviewerProcs.map((p) => p.id), blocked.id] } } });
        await deleteMembershipsWithDependents(fixtureClient, { id: reviewerMembership.id });
    });

    it("leaves the viewer's own household's check reviews out of the board counts, and keeps its applications", async () => {
        const counts = async () => {
            const { membership, applicationsTotal } = (await (await callAs({ id: boardId, householdId: householdBId, isBoardMember: true })).json()).admin;
            return { membership, applicationsTotal } as { membership: number; applicationsTotal: number };
        };
        const before = await counts();
        const ownMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: householdBId, status: 'ACTIVE' } });
        const ids: number[] = [];
        try {
            ids.push((await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: boardId, ...applicationTracks('PERSON_BG', 'BLOCKED') } })).id);
            expect(await counts()).toEqual(before);

            ids.push((await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: ownMembership.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'BLOCKED') } })).id);
            expect(await counts()).toEqual({ membership: before.membership + 1, applicationsTotal: before.applicationsTotal + 1 });

            ids.push((await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: secondMemberId, ...applicationTracks('PERSON_BG', 'BLOCKED') } })).id);
            expect(await counts()).toEqual({ membership: before.membership + 2, applicationsTotal: before.applicationsTotal + 2 });
        } finally {
            await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: ids } } });
            await deleteMembershipsWithDependents(fixtureClient, { id: ownMembership.id });
        }
    });

    it("leaves the viewer's own household's check reviews out of the incomplete count", async () => {
        const incomplete = async () =>
            (await (await callAs({ id: boardId, householdId: householdBId, isBoardMember: true })).json()).admin.applicationsIncomplete as number;
        const review = async (subjectPersonId: number) =>
            (await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW') } })).id;
        const before = await incomplete();
        const ids: number[] = [];
        try {
            ids.push(await review(boardId));
            expect(await incomplete()).toBe(before);
            ids.push(await review(secondMemberId));
            expect(await incomplete()).toBe(before + 1);
        } finally {
            await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: ids } } });
        }
    });

    describe('unset Settings → Email addresses', () => {
        const ADDRESSES = {
            financeAlertEmailAddress: `finance-${TAG}@example.com`,
            boardEmailAddress: `board-${TAG}@example.com`,
            sysadminEmailAddress: `sysadmins-${TAG}@example.com`,
            bgReviewerEmailAddress: `reviewers-${TAG}@example.com`,
            financeContactEmail: `contact-${TAG}@example.com`,
        };
        const UNSET: Prisma.BoardSettingsUncheckedUpdateInput = Object.fromEntries(Object.keys(ADDRESSES).map((field) => [field, null]));
        let saved: Prisma.BoardSettingsUncheckedUpdateInput = {};

        const openIssues = async () => {
            const res = await callAs({ id: boardId, householdId: householdBId, isBoardMember: true });
            const data = await res.json();
            return data.configHealth?.openIssues as number;
        };

        beforeAll(async () => {
            saved = await prisma.boardSettings.upsert({
                where: { id: 1 }, create: { id: 1 }, update: {},
                select: { financeAlertEmailAddress: true, boardEmailAddress: true, sysadminEmailAddress: true, bgReviewerEmailAddress: true, financeContactEmail: true },
            });
        });

        afterAll(async () => {
            await prisma.boardSettings.update({ where: { id: 1 }, data: saved });
        });

        it.each(Object.keys(ADDRESSES))('an unset %s adds one to the red System Status count', async (field) => {
            await prisma.boardSettings.update({ where: { id: 1 }, data: ADDRESSES });
            const allSet = await openIssues();

            const unset: Prisma.BoardSettingsUncheckedUpdateInput = { [field]: null };
            await prisma.boardSettings.update({ where: { id: 1 }, data: unset });
            expect(await openIssues()).toBe(allSet + 1);
        });

        it('all five unset add five', async () => {
            await prisma.boardSettings.update({ where: { id: 1 }, data: ADDRESSES });
            const allSet = await openIssues();

            await prisma.boardSettings.update({ where: { id: 1 }, data: UNSET });
            expect(await openIssues()).toBe(allSet + 5);
        });
    });

    describe('stuck Problems items', () => {
        const DAY_MS = 24 * 60 * 60 * 1000;
        // Date faked only (timers real) so Prisma's pg pool keeps working; the clock moves past the shared count's reuse window.
        const DATE_ONLY: Parameters<typeof jest.useFakeTimers>[0] = {
            doNotFake: [
                'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
                'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask',
                'requestAnimationFrame', 'cancelAnimationFrame', 'hrtime', 'performance',
            ],
        };
        const flagged: number[] = [];

        afterEach(async () => {
            jest.useRealTimers();
            await prisma.person.deleteMany({ where: { id: { in: flagged.splice(0) } } });
        });

        const stuckProblems = async (user: object) => {
            jest.setSystemTime(Date.now() + PROBLEMS_COUNT_TTL_MS);
            const data = await (await callAs(user)).json();
            return data.configHealth?.stuckProblems as number | undefined;
        };

        it('counts an item stuck more than a day for the board, not one stuck an hour, and gives a non-admin no count', async () => {
            jest.useFakeTimers({ ...DATE_ONLY, now: new Date() });
            const board = { id: boardId, householdId: householdBId, isBoardMember: true };
            const before = (await stuckProblems(board))!;

            const flag = async (name: string, ageMs: number) => {
                const p = await fixtureClient.person.create({
                    data: { email: `${name}-${TAG}@example.com`, name, householdId: householdBId, emailUndeliverableAt: new Date(Date.now() - ageMs) },
                });
                flagged.push(p.id);
            };
            await flag('stuck-day', 2 * DAY_MS);
            await flag('stuck-hour', 60 * 60 * 1000);

            expect(await stuckProblems(board)).toBe(before + 1);
            expect(await stuckProblems({ id: leadId, householdId: householdAId })).toBeUndefined();
        });
    });

    // Nothing in this repo schedules the crons, so a sweep that stops firing is
    // invisible until the ledger goes cold. That has to reach the board's red System
    // Status pill — and only the board's — as does a sweep that runs but cannot
    // finish its work.
    describe('unhealthy cron jobs', () => {
        const JOB = `nav-badge-${TAG}`;
        // Due daily at midnight UTC, so a success 49 hours old is late.
        const LATE_MS = 49 * 60 * 60 * 1000;
        const prevSchedules = process.env.CRON_SCHEDULES;
        // Scheduled only once `before` is counted, so the job's never-run lateness stays out of the baseline.
        const schedule = () => {
            process.env.CRON_SCHEDULES = JSON.stringify([{ job: JOB, schedule: 'cron(0 0 * * ? *)', timezone: 'UTC' }]);
        };

        beforeEach(() => {
            delete process.env.CRON_SCHEDULES;
        });

        afterAll(() => {
            if (prevSchedules === undefined) delete process.env.CRON_SCHEDULES;
            else process.env.CRON_SCHEDULES = prevSchedules;
        });

        const unhealthyCount = async (user: object) => {
            const res = await callAs(user);
            const data = await res.json();
            return data.configHealth?.unhealthyCronJobs as number | undefined;
        };

        // Functions, not constants: the ids are assigned in beforeAll, which runs
        // after this describe body is evaluated.
        const board = () => ({ id: boardId, householdId: householdBId, isBoardMember: true });
        const nonAdmin = () => ({ id: leadId, householdId: householdAId });

        afterEach(async () => {
            await prisma.cronRunLog.deleteMany({ where: { job: JOB } });
        });

        it('a recent success does not count', async () => {
            const before = (await unhealthyCount(board()))!;
            schedule();
            await prisma.cronRunLog.create({
                data: { job: JOB, startedAt: new Date(), finishedAt: new Date(), success: true },
            });

            expect(await unhealthyCount(board())).toBe(before);
        });

        // The freeze this split exists to prevent: one poison row must not make a job
        // that ran last night read as stopped, and must not go unreported either.
        it('a completed-but-unclean run raises the count without ever going stale', async () => {
            const before = (await unhealthyCount(board()))!;
            schedule();
            await prisma.cronRunLog.create({
                data: { job: JOB, startedAt: new Date(), finishedAt: new Date(), success: true, error: '1 item(s) failed' },
            });

            expect(await unhealthyCount(board())).toBe(before + 1);

            // ...and the panel shows it as run-recently, not as stopped.
            const status = (await getCronJobStatuses()).find((j) => j.job === JOB);
            expect(status?.stale).toBe(false);
            expect(status?.lastError).toBe('1 item(s) failed');
        });

        it('a job whose last success is older than the threshold raises the count', async () => {
            const before = (await unhealthyCount(board()))!;
            schedule();
            const long = new Date(Date.now() - LATE_MS);
            await prisma.cronRunLog.create({
                data: { job: JOB, startedAt: long, finishedAt: long, success: true },
            });

            expect(await unhealthyCount(board())).toBe(before + 1);
        });

        it('failed runs do not refresh a stale job — only a success clears it', async () => {
            const before = (await unhealthyCount(board()))!;
            schedule();
            const long = new Date(Date.now() - LATE_MS);
            await prisma.cronRunLog.createMany({
                data: [
                    { job: JOB, startedAt: long, finishedAt: long, success: true },
                    { job: JOB, startedAt: new Date(), finishedAt: new Date(), success: false, error: 'boom' },
                ],
            });

            expect(await unhealthyCount(board())).toBe(before + 1);
        });

        it('a non-board, non-admin caller gets no count at all', async () => {
            schedule();
            const long = new Date(Date.now() - LATE_MS);
            await prisma.cronRunLog.create({
                data: { job: JOB, startedAt: long, finishedAt: long, success: true },
            });

            const res = await callAs(nonAdmin());
            const data = await res.json();
            expect(data.configHealth).toBeUndefined();
            expect(await unhealthyCount(board())).toBeGreaterThanOrEqual(1);
        });
    });
});
