/**
 * @jest-environment node
 */
/**
 * Integration Tests for Cron Pending-Participants API
 * Tests GET /api/cron/pending-participants — the NON-DESTRUCTIVE sweep that warns
 * unpaid PENDING enrollments at day 1/3/6 and flags day-7+ rows as overdue for the
 * board. The cron never removes anyone (removal is a human,
 * board-driven action) — it warns the household and, at day 3+/7+, digests the
 * board once per run so a person decides what happens next.
 *
 * The route reads `pendingSince` and computes diffDays = floor((now - pendingSince)/day).
 * We seed enrollments with controlled pendingSince so each boundary is hit:
 *   day 1/3/6  -> warned, row survives
 *   day 7+     -> flagged overdue, row survives (never deleted)
 * Rows with an open fee-help request, and held refused ones, are filtered out of the
 * query entirely and therefore survive forever regardless of age.
 */

import { GET } from '@/app/api/cron/pending-participants/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { fixtureProgramName } from '@/test-helpers/programName';
import { createFixtureLeader, deleteFixtureLeader } from '@/test-helpers/programLeader';

const DAY_MS = 24 * 60 * 60 * 1000;
// Half-day offset puts each row safely inside its target day so floor() is stable.
const daysAgo = (now: number, d: number) => new Date(now - d * DAY_MS - DAY_MS / 2);

const mkReq = (auth?: string) => new Request('http://localhost:4000/api/cron/pending-participants', {
    method: 'GET',
    headers: auth ? { authorization: auth } : {}
}) as unknown as Request;

const BOARD_LIST = 'board-pending-cron-email-test@example.com';

let restoreBoardSettings: () => Promise<void> = async () => {};
let leaderId: number;
beforeAll(async () => {
    leaderId = await createFixtureLeader(fixtureClient, 'Pending Cron Leader');
    restoreBoardSettings = await snapshotBoardSettings();
    await prisma.boardSettings.upsert({ where: { id: 1 }, update: { boardEmailAddress: BOARD_LIST }, create: { id: 1, boardEmailAddress: BOARD_LIST } });
});
// The digest lists a day-3 row once, by the first run after it; each test is that first run.
beforeEach(async () => {
    await prisma.cronRunLog.deleteMany({ where: { job: 'pending-participants' } });
});
afterAll(async () => {
    await prisma.emailOutbox.deleteMany({ where: { OR: [{ recipient: BOARD_LIST }, { recipient: { contains: 'pending-cron' } }] } });
    await restoreBoardSettings();
    await deleteFixtureLeader(fixtureClient, leaderId);
});

/** The Board digests written to the email outbox since `since`; the digest is sent through it, not the email mock. */
const boardDigests = async (since: Date) =>
    (await prisma.emailOutbox.findMany({ where: { templateKey: 'board.pendingDigest', recipient: BOARD_LIST, createdAt: { gte: since } } }))
        .map((r) => ({ to: r.recipient, subject: r.subject, html: r.html, status: r.status }));

/** Every email written to the outbox since `since`; the household warnings are sent through it. */
const outboxSince = async (since: Date) =>
    (await prisma.emailOutbox.findMany({ where: { createdAt: { gte: since } }, orderBy: { id: 'asc' } }))
        .map((r) => ({ to: r.recipient, subject: r.subject, html: r.html, status: r.status, about: r.about }));

describe('Cron Pending-Participants API Integration Tests', () => {

    describe('auth', () => {
        it('returns 401 when the Authorization header is missing', async () => {
            process.env.CRON_SECRET = 'test-secret';
            const res = await GET(mkReq());
            expect(res.status).toBe(401);
        });

        it('returns 401 when the cron secret is wrong', async () => {
            process.env.CRON_SECRET = 'test-secret';
            const res = await GET(mkReq('Bearer wrong-secret'));
            expect(res.status).toBe(401);
        });
    });

    describe('sweep at diffDays boundaries', () => {
        let programId: number;
        const ids: Record<string, number> = {};

        const mkParticipant = async (key: string) => {
            // Person.email is lowercased at write time by the emailNormalize Prisma
            // extension (src/lib/prismaEmailNormalize.ts), so every seed/assertion in
            // this file uses lowercase email strings throughout.
            const p = await fixtureClient.person.create({
                data: { email: `${key.toLowerCase()}-pending-cron-test@example.com`, name: `${key} Pending Cron`, isHouseholdLead: true, household: { create: { name: "Test HH" } } }
            });
            ids[key] = p.id;
            return p.id;
        };

        beforeAll(async () => {
            // Clean up any leaked state
            const leaked = await prisma.person.findMany({
                where: { email: { contains: 'pending-cron-test' } },
                select: { id: true }
            });
            const leakedIds = leaked.map(u => u.id);
            await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: leakedIds } } });
            await prisma.person.deleteMany({ where: { id: { in: leakedIds } } });
            await prisma.program.deleteMany({ where: { name: { contains: 'Pending Cron Test' } } });

            const program = await prisma.program.create({
                data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Pending Cron Test Program'), phase: 'UPCOMING', enrollmentStatus: 'OPEN' }
            });
            programId = program.id;

            const now = Date.now();
            await mkParticipant('day1');
            await mkParticipant('day3');
            await mkParticipant('day6');
            await mkParticipant('day7');
            await mkParticipant('plan'); // PENDING_HELD (open request, seat held) -> never swept
            await mkParticipant('holdFailed'); // PENDING_HOLD_FAILED (open request, no seat held) -> also never swept
            await mkParticipant('denied'); // PENDING_HELD_DENIED -> the board's to settle, never this sweep's
            await mkParticipant('deniedUnheld'); // PENDING_DENIED: refused with no seat held -> warned like any unpaid place

            await fixtureClient.programParticipant.createMany({
                data: [
                    { programId, personId: ids.day1, status: 'PENDING', pendingSince: daysAgo(now, 1) },
                    { programId, personId: ids.day3, status: 'PENDING', pendingSince: daysAgo(now, 3) },
                    { programId, personId: ids.day6, status: 'PENDING', pendingSince: daysAgo(now, 6) },
                    { programId, personId: ids.day7, status: 'PENDING', pendingSince: daysAgo(now, 7) },
                    // A genuine held request stamps inventoryHeldAt (that's what the apply-time -1 does).
                    { programId, personId: ids.plan, status: 'PENDING', pendingSince: daysAgo(now, 8), isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', inventoryHeldAt: daysAgo(now, 8) },
                    // PENDING_HOLD_FAILED: the apply-time -1 failed, so the request is open but no seat is held.
                    // The open request still excludes it from the sweep — it is the board's
                    // problem (Shopify reconciliation queue), NEVER the applicant's, so it must survive.
                    { programId, personId: ids.holdFailed, status: 'PENDING', pendingSince: daysAgo(now, 9), isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', inventoryHeldAt: null },
                    { programId, personId: ids.deniedUnheld, status: 'PENDING', pendingSince: daysAgo(now, 6), feeHelpRequest: 'DENIED' },
                    // Denied 10 days after enrolling: pendingSince is way past the 7-day
                    // overdue tier, but a held, denied place is never swept.
                    { programId, personId: ids.denied, status: 'PENDING', pendingSince: daysAgo(now, 10), isPaymentPlanRequested: false, feeHelpRequest: 'DENIED', paymentPlanDeniedAt: daysAgo(now, 0), inventoryHeldAt: daysAgo(now, 10) },
                ]
            });
        });

        afterAll(async () => {
            const idList = Object.values(ids);
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.person.deleteMany({ where: { id: { in: idList } } });
            await prisma.program.deleteMany({ where: { id: programId } });
        });

        it('warns at days 1/3/6, flags day 7+ as overdue, and never deletes anyone', async () => {
            process.env.CRON_SECRET = 'test-secret';
            const res = await GET(mkReq('Bearer test-secret'));
            expect(res.status).toBe(200);

            const data = await res.json();
            expect(data.success).toBe(true);
            // day1, day3, day6, day7 and the unheld refusal owe payment -> processed.
            expect(data.processed).toBe(5);
            // day1, day3, day6 and the unheld refusal (day 6) warned; day7 overdue.
            expect(data.warned).toBe(4);
            expect(data.overdue).toBe(1);
            expect(data).not.toHaveProperty('kicked');

            // DB reality: nothing is deleted — every row, including day7, survives.
            const survivors = await prisma.programParticipant.findMany({ where: { programId } });
            const survivorPids = survivors.map(s => s.personId).sort((a, b) => a - b);
            expect(survivorPids).toEqual([ids.day1, ids.day3, ids.day6, ids.day7, ids.plan, ids.holdFailed, ids.denied, ids.deniedUnheld].sort((a, b) => a - b));

            const day7 = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: ids.day7 } }
            });
            expect(day7).not.toBeNull();
        });
    });

    describe('leadership digest — nothing due', () => {
        let programId: number;
        let personId: number;

        beforeAll(async () => {
            const leaked = await prisma.person.findMany({
                where: { email: { contains: 'pending-cron-nodigest-test' } },
                select: { id: true }
            });
            const leakedIds = leaked.map(u => u.id);
            await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: leakedIds } } });
            await prisma.person.deleteMany({ where: { id: { in: leakedIds } } });
            await prisma.program.deleteMany({ where: { name: 'Pending Cron NoDigest Test Program' } });

            const program = await prisma.program.create({
                data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Pending Cron NoDigest Test Program'), phase: 'UPCOMING', enrollmentStatus: 'OPEN' }
            });
            programId = program.id;

            const person = await fixtureClient.person.create({
                data: { email: 'nodigest-pending-cron-nodigest-test@example.com', name: 'NoDigest Person', isHouseholdLead: true, household: { create: { name: 'NoDigest HH' } } }
            });
            personId = person.id;

            // day-1 only: warned, but neither the "approaching" (day 3) nor
            // "overdue" (day 7+) digest tier.
            await fixtureClient.programParticipant.create({
                data: { programId, personId, status: 'PENDING', pendingSince: daysAgo(Date.now(), 1) }
            });
        });

        afterAll(async () => {
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.person.deleteMany({ where: { id: personId } });
            await prisma.program.deleteMany({ where: { id: programId } });
        });

        it('sends no leadership digest when nothing is at day-3/7+', async () => {
            process.env.CRON_SECRET = 'test-secret';
            const since = new Date();
            const res = await GET(mkReq('Bearer test-secret'));
            expect(res.status).toBe(200);

            expect(await boardDigests(since)).toHaveLength(0);
        });
    });

    describe('email dispatch', () => {
        // Own program (distinct name -> distinct subject text) so assertions here
        // can't be confused by other describes' rows, which survive and get
        // re-processed every time GET runs later in the file.
        let emailProgramId: number;
        let householdAId: number;
        let householdBId: number;
        let householdOverdueId: number;
        let householdBoardId: number;
        const eids: Record<string, number> = {};

        beforeAll(async () => {
            const leaked = await prisma.person.findMany({
                where: { email: { contains: 'pending-cron-email-test' } },
                select: { id: true }
            });
            const leakedIds = leaked.map(u => u.id);
            await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: leakedIds } } });
            await prisma.person.deleteMany({ where: { id: { in: leakedIds } } });
            await prisma.program.deleteMany({ where: { name: 'Pending Cron Email Test Program' } });

            const program = await prisma.program.create({
                data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Pending Cron Email Test Program'), phase: 'UPCOMING', enrollmentStatus: 'OPEN' }
            });
            emailProgramId = program.id;

            // Household A: a lead + a child (both have email) -> day-6 FINAL WARNING
            // must reach both the lead's address and the participant's own address.
            const householdA = await prisma.household.create({ data: { name: 'Email Test HH A' } });
            householdAId = householdA.id;
            const leadA = await fixtureClient.person.create({
                data: { email: 'leada-pending-cron-email-test@example.com', name: 'Lead A', householdId: householdAId, isHouseholdLead: true }
            });
            const day6Child = await fixtureClient.person.create({
                data: { email: 'day6child-pending-cron-email-test@example.com', name: 'Day6 Child', householdId: householdAId }
            });
            eids.leadA = leadA.id;
            eids.day6Child = day6Child.id;

            // Household B: a lead (has email) + a child with NO email -> only the lead
            // should be resolved; the child drops out silently, nothing errors. This
            // child is also the "approaching deadline" (day 3) person in the digest.
            const householdB = await prisma.household.create({ data: { name: 'Email Test HH B' } });
            householdBId = householdB.id;
            const leadB = await fixtureClient.person.create({
                data: { email: 'leadb-pending-cron-email-test@example.com', name: 'Lead B', householdId: householdBId, isHouseholdLead: true }
            });
            const noEmailChild = await fixtureClient.person.create({
                data: { email: null, name: 'No Email Child', householdId: householdBId }
            });
            eids.leadB = leadB.id;
            eids.noEmailChild = noEmailChild.id;

            // Day-8 candidate: overdue, but NEVER removed by the cron — it
            // only shows up in the leadership digest, flagged for a human to act on.
            const householdC = await prisma.household.create({ data: { name: 'Email Test HH C' } });
            householdOverdueId = householdC.id;
            const overdue = await fixtureClient.person.create({
                data: { email: 'overdue-pending-cron-email-test@example.com', name: 'Overdue Person', isHouseholdLead: true, householdId: householdOverdueId }
            });
            eids.overdue = overdue.id;

            // A Board member, whom the digest reaches only through the Board list.
            const boardHousehold = await prisma.household.create({ data: { name: 'Email Test HH Board' } });
            householdBoardId = boardHousehold.id;
            const board = await fixtureClient.person.create({
                data: { email: 'board-member-pending-cron-email-test@example.com', name: 'Board Member', isHouseholdLead: true, householdId: householdBoardId, isBoardMember: true }
            });
            eids.board = board.id;

            const now = Date.now();
            await fixtureClient.programParticipant.createMany({
                data: [
                    { programId: emailProgramId, personId: eids.day6Child, status: 'PENDING', pendingSince: daysAgo(now, 6) },
                    { programId: emailProgramId, personId: eids.noEmailChild, status: 'PENDING', pendingSince: daysAgo(now, 3) },
                    { programId: emailProgramId, personId: eids.overdue, status: 'PENDING', pendingSince: daysAgo(now, 8) },
                ]
            });
        });

        afterAll(async () => {
            const idList = Object.values(eids);
            await fixtureClient.programParticipant.deleteMany({ where: { programId: emailProgramId } });
            await prisma.person.deleteMany({ where: { id: { in: idList } } });
            await prisma.program.deleteMany({ where: { id: emailProgramId } });
            await prisma.household.deleteMany({ where: { id: { in: [householdAId, householdBId, householdOverdueId, householdBoardId] } } });
        });

        it('sends real warning emails, once per rule, only for live rows, and never a removal email', async () => {
            process.env.CRON_SECRET = 'test-secret';
            const since = new Date();
            const res = await GET(mkReq('Bearer test-secret'));
            expect(res.status).toBe(200);

            const sent = await outboxSince(since);

            // day-6 FINAL WARNING -> household lead AND the participant, both have email.
            const finalWarning = sent.filter((e) => e.subject === 'FINAL WARNING: 24 hours left to pay for Pending Cron Email Test Program');
            expect(finalWarning.map((e) => e.to).sort()).toEqual([
                'day6child-pending-cron-email-test@example.com',
                'leada-pending-cron-email-test@example.com',
            ]);
            expect(finalWarning[0].html).toContain('Pending Cron Email Test Program');
            expect(finalWarning[0].html).toContain('may be released by the board');
            expect(finalWarning[0].about).toBe('Unpaid-place day-6 warning to the household of Day6 Child for Pending Cron Email Test Program');

            // day-3 reminder for the null-email child -> only the lead is resolved; no throw.
            const day3Warning = sent.filter((e) => e.subject === 'Please pay for Pending Cron Email Test Program within 4 days');
            expect(day3Warning.map((e) => e.to)).toEqual(['leadb-pending-cron-email-test@example.com']);

            // No removal email exists, for anyone, at any age.
            const removalEmails = sent.filter((e) => e.subject.includes('Removed from'));
            expect(removalEmails).toHaveLength(0);

            // (a) day-8 row is NOT deleted.
            const overdueRow = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId: emailProgramId, personId: eids.overdue } }
            });
            expect(overdueRow).not.toBeNull();
        });

        it('sends exactly one leadership digest to the board, covering the day-3 and day-8 people', async () => {
            process.env.CRON_SECRET = 'test-secret';
            const since = new Date();
            const res = await GET(mkReq('Bearer test-secret'));
            expect(res.status).toBe(200);

            const sent = await outboxSince(since);
            const digest = await boardDigests(since);
            expect(digest).toHaveLength(1);
            expect(digest[0]).toMatchObject({ to: BOARD_LIST, status: 'SENT' });
            expect(digest[0].subject).toMatch(/^Non-payment digest:/);
            expect(sent.filter((e) => e.to === 'board-member-pending-cron-email-test@example.com')).toHaveLength(0);
            expect(digest[0].html).toContain('No Email Child — Pending Cron Email Test Program (day 3)');
            expect(digest[0].html).toContain('Overdue Person — Pending Cron Email Test Program (day 8)');
            expect(digest[0].html).toContain('action needed: remove the enrollment or contact the household');
        });
    });

    describe('a run that comes late', () => {
        let programId: number;
        let householdId: number;
        let personId: number;
        const TO = 'late-pending-cron-late-test@example.com';

        beforeAll(async () => {
            const program = await prisma.program.create({
                data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Pending Cron Late Test Program'), phase: 'UPCOMING', enrollmentStatus: 'OPEN' }
            });
            programId = program.id;
            const household = await prisma.household.create({ data: { name: 'Late Test HH' } });
            householdId = household.id;
            personId = (await fixtureClient.person.create({ data: { email: TO, name: 'Late Lead', householdId, isHouseholdLead: true } })).id;
            await fixtureClient.programParticipant.create({ data: { programId, personId, status: 'PENDING', pendingSince: daysAgo(Date.now(), 4) } });
        });

        beforeEach(async () => {
            await prisma.emailOutbox.deleteMany({ where: { recipient: TO } });
        });

        afterAll(async () => {
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.person.deleteMany({ where: { id: personId } });
            await prisma.program.deleteMany({ where: { id: programId } });
            await prisma.household.deleteMany({ where: { id: householdId } });
        });

        const warnings = async () => (await prisma.emailOutbox.findMany({ where: { recipient: TO } })).map((r) => r.templateKey);

        it('sends the missed day-3 warning on day 4, once, with 3 days left', async () => {
            process.env.CRON_SECRET = 'test-secret';
            await GET(mkReq('Bearer test-secret'));
            await GET(mkReq('Bearer test-secret'));
            expect(await warnings()).toEqual(['participant.pendingWarning.day3']);
            const { subject } = await prisma.emailOutbox.findFirstOrThrow({ where: { recipient: TO } });
            expect(subject).toBe('Please pay for Pending Cron Late Test Program within 3 days');
        });

        it('sends nothing when the warning is in the outbox under a random key', async () => {
            process.env.CRON_SECRET = 'test-secret';
            await GET(mkReq('Bearer test-secret'));
            await prisma.emailOutbox.updateMany({ where: { recipient: TO }, data: { idempotencyKey: `outbox-late-test-${personId}` } });
            await GET(mkReq('Bearer test-secret'));
            expect(await warnings()).toEqual(['participant.pendingWarning.day3']);
        });
    });

    describe('an ended program', () => {
        let programId: number;
        let householdId: number;

        beforeAll(async () => {
            await prisma.program.deleteMany({ where: { name: 'Pending Cron Ended Test Program' } });
            const program = await prisma.program.create({
                data: { leadMentorId: leaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-06-30'), ...fixtureProgramName('Pending Cron Ended Test Program'), phase: 'FINISHED', enrollmentStatus: 'CLOSED' }
            });
            programId = program.id;
            const household = await prisma.household.create({ data: { name: 'Ended Test HH' } });
            householdId = household.id;
            const lead = await fixtureClient.person.create({
                data: { email: 'lead-pending-cron-ended-test@example.com', name: 'Ended Lead', householdId, isHouseholdLead: true }
            });
            await fixtureClient.programParticipant.create({
                data: { programId, personId: lead.id, status: 'PENDING', pendingSince: daysAgo(Date.now(), 6) }
            });
        });

        afterAll(async () => {
            await fixtureClient.programParticipant.deleteMany({ where: { programId } });
            await prisma.person.deleteMany({ where: { householdId } });
            await prisma.program.deleteMany({ where: { id: programId } });
            await prisma.household.deleteMany({ where: { id: householdId } });
        });

        it('sends the family no payment reminder', async () => {
            process.env.CRON_SECRET = 'test-secret';
            const since = new Date();
            const res = await GET(mkReq('Bearer test-secret'));
            expect(res.status).toBe(200);

            const sent = await outboxSince(since);
            expect(sent.filter((e) => e.subject.includes('Pending Cron Ended Test Program'))).toHaveLength(0);
        });
    });
});
