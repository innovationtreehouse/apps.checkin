/**
 * @jest-environment node
 */
/**
 * Integration tests for manual review mode of the per-person background
 * check: the board-driven "record an external check → submit for review" action.
 *   - submit opens a PERSON_BG (dedup-guarded) + sets bgConsentAt + is audit-logged,
 *     is idempotent, and the route rejects a non-board/non-sysadmin caller;
 *   - queue gating flips on submit: an unsubmitted PERSON_BG is NOT listed/counted,
 *     a submitted one IS — with the subject identity rendered (incl. no household);
 *   - end-to-end: submit → two distinct-household reviewers attest → only the
 *     subject is stamped → the compliance dashboard PERSON_BG_NEEDED clears.
 *
 * Modeled on membershipReviewAPI / personBgComplianceAPI / personBgTriggers.
 */

import { submitPersonBgForReview } from '@/lib/membership/personBgSubmit';
import { POST as SUBMIT_BG } from '@/app/api/membership-audit/person-bg/route';
import { GET as REVIEW_QUEUE } from '@/app/api/membership/reviews/route';
import { orgToday } from '@/lib/appSettings';
import { loadCompliancePolicy } from '@/lib/membership/compliance/policy';
import { peopleOwingCheck } from '@/lib/membership/compliance/people';
import { attest, eligibleReviewProcessIds } from '@/lib/membership/review';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { getServerSession } from 'next-auth/next';
import { sendEmail } from '@/lib/email';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { createFixtureLeader, deleteFixtureLeader } from '@/test-helpers/programLeader';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
// The reviewer ping is exercised (notifyReviewers) but must not hit Resend.
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));
const sendEmailMock = sendEmail as jest.Mock;

const TAG = 'person-bg-submit-test';
const REVIEWER_LIST = `reviewers-${TAG}@example.com`;
const RECHECK_MONTHS = 12;
const BOUNDARY_SEED = new Date('2000-09-01');
const ADULT_DOB = new Date('1990-01-01');

function as(id: number, roles: { isBackgroundCheckReviewer?: boolean; isBoardMember?: boolean; isSysadmin?: boolean } = {}) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: false, isBackgroundCheckReviewer: false, ...roles } });
}
function jsonReq(body: unknown) {
    return new Request('http://localhost:4000/x', { method: 'POST', body: JSON.stringify(body) }) as never;
}
function getReq() {
    return new Request('http://localhost:4000/x') as never;
}

async function makeHousehold(slug: string) {
    return { id: await householdWithLead(fixtureClient, { name: `${TAG} ${slug}` }) };
}
async function makePerson(slug: string, householdId: number, data: Partial<{ dateOfBirth: Date | null; lastBackgroundCheck: Date | null; isBackgroundCheckReviewer: boolean; isBoardMember: boolean }> = {}) {
    return fixtureClient.person.create({
        data: {
            email: `${slug}-${TAG}@example.com`,
            name: slug,
            householdId,
            dateOfBirth: data.dateOfBirth ?? null,
            lastBackgroundCheck: data.lastBackgroundCheck ?? null,
            isBackgroundCheckReviewer: data.isBackgroundCheckReviewer ?? false,
            isBoardMember: data.isBoardMember ?? false,
            roles: roleRows(data),
        },
    });
}
let programLeaderId: number;
beforeAll(async () => { programLeaderId = await createFixtureLeader(fixtureClient, 'BG Manual Submit Leader'); });
afterAll(() => deleteFixtureLeader(fixtureClient, programLeaderId));

async function attachToProgram(slug: string, personId: number) {
    const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`${TAG} ${slug} program`) } });
    await fixtureClient.programParticipant.create({ data: { programId: program.id, personId } });
    return program.id;
}
function personBgFor(personId: number) {
    return prisma.orgMembershipProcess.findFirst({ where: { kind: 'PERSON_BG', subjectPersonId: personId }, orderBy: { id: 'desc' } });
}
function personBgCountFor(personId: number) {
    return prisma.orgMembershipProcess.count({ where: { kind: 'PERSON_BG', subjectPersonId: personId } });
}
async function setRecheckMonths(months: number) {
    await prisma.boardSettings.upsert({
        where: { id: 1 },
        create: { id: 1, bgRecheckMonths: months, orgMembershipYearBoundary: BOUNDARY_SEED },
        update: { bgRecheckMonths: months, orgMembershipYearBoundary: BOUNDARY_SEED },
    });
}

async function cleanup() {
    // People created directly (no household) are tagged via email; households via name.
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = hhs.map((h) => h.id);
    const progs = await prisma.program.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const progIds = progs.map((p) => p.id);
    const taggedPeople = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
    const peopleIds = taggedPeople.map((p) => p.id);
    // A nameless household (the "no household context" fixture) isn't matched by name —
    // reap it via the tagged person that lives in it.
    const peopleHhIds = taggedPeople.map((p) => p.householdId);
    const procs = await prisma.orgMembershipProcess.findMany({
        where: { OR: [{ orgMembership: { householdId: { in: ids } } }, { subjectPersonId: { in: peopleIds } }] },
        select: { id: true },
    });
    const pids = procs.map((p) => p.id);
    await prisma.backgroundCheckAttestation.deleteMany({ where: { processId: { in: pids } } });
    await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: progIds } } });
    await prisma.programVolunteer.deleteMany({ where: { programId: { in: progIds } } });
    await prisma.program.deleteMany({ where: { id: { in: progIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: pids } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { householdId: { in: [...ids, ...peopleHhIds] } } });
    await prisma.household.deleteMany({ where: { id: { in: [...ids, ...peopleHhIds] } } });
}

describe('manual PERSON_BG submit + queue gating + e2e', () => {
    let restoreBoardSettings: () => Promise<void> = async () => {};
    let rev1 = 0, rev2 = 0, board = 0, nonReviewer = 0;

    beforeAll(async () => {
        await cleanup();
        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({ where: { id: 1 }, update: { bgReviewerEmailAddress: REVIEWER_LIST }, create: { id: 1, bgReviewerEmailAddress: REVIEWER_LIST } });
        await setRecheckMonths(RECHECK_MONTHS);

        const hhA = await makeHousehold('revA');
        const hhB = await makeHousehold('revB');
        const hhC = await makeHousehold('misc');
        rev1 = (await makePerson('rev1', hhA.id, { isBackgroundCheckReviewer: true })).id;
        rev2 = (await makePerson('rev2', hhB.id, { isBackgroundCheckReviewer: true })).id;
        board = (await makePerson('board', hhC.id, { isBoardMember: true })).id;
        nonReviewer = (await makePerson('nonreviewer', hhC.id)).id;
    });

    afterAll(async () => {
        await prisma.emailOutbox.deleteMany({ where: { recipient: REVIEWER_LIST } });
        await cleanup();
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    it('submit opens a PERSON_BG, sets bgConsentAt, audit-logs it, and is idempotent', async () => {
        const hh = await makeHousehold('submitHh');
        const subject = await makePerson('submit-subject', hh.id, { dateOfBirth: ADULT_DOB });
        await attachToProgram('submit', subject.id);

        sendEmailMock.mockClear();
        const reviewerPings = () => prisma.emailOutbox.count({ where: { recipient: REVIEWER_LIST, templateKey: 'membership.reviewNeeded' } });
        const pingsBefore = await reviewerPings();
        await submitPersonBgForReview(subject.id, board);

        const proc = await personBgFor(subject.id);
        expect(proc).not.toBeNull();
        expect(proc!.status).toBe('PENDING_BG_REVIEW');
        expect(proc!.bgConsentAt).not.toBeNull(); // review-ready
        expect(await personBgCountFor(subject.id)).toBe(1);
        // Audit: the open (CREATE) + the consent mark (EDIT) both landed on this process.
        const audits = await prisma.auditLog.count({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: proc!.id } });
        expect(audits).toBeGreaterThanOrEqual(1);
        // First submit pinged the reviewer list alone, through the email outbox.
        expect(await reviewerPings()).toBe(pingsBefore + 1);
        expect(sendEmailMock.mock.calls.length).toBe(0);

        // Idempotent: a second submit does not double-open and does not re-ping.
        await submitPersonBgForReview(subject.id, board);
        expect(await personBgCountFor(subject.id)).toBe(1);
        expect(await reviewerPings()).toBe(pingsBefore + 1);
        expect(sendEmailMock.mock.calls.length).toBe(0);
    });

    it('route rejects an anon (401) and a non-board / non-sysadmin caller (403), no obligation opened', async () => {
        const hh = await makeHousehold('gateHh');
        const subject = await makePerson('gate-subject', hh.id, { dateOfBirth: ADULT_DOB });

        // Anonymous — no session.
        (getServerSession as jest.Mock).mockResolvedValue(null);
        expect((await SUBMIT_BG(jsonReq({ personId: subject.id }))).status).toBe(401);

        // Authenticated but unprivileged.
        as(nonReviewer, {});
        const res = await SUBMIT_BG(jsonReq({ personId: subject.id }));
        expect(res.status).toBe(403);
        expect(await personBgCountFor(subject.id)).toBe(0);

        // Board caller succeeds through the same route.
        as(board, { isBoardMember: true });
        const ok = await SUBMIT_BG(jsonReq({ personId: subject.id }));
        expect(ok.status).toBe(200);
        expect(await personBgCountFor(subject.id)).toBe(1);
    });

    it('queue gating flips on submit — excluded until submitted, then listed with subject identity (incl. no household)', async () => {
        // Subject WITH a household, distinct from the reviewers.
        const subjHh = await makeHousehold('queueSubjHh');
        const subject = await makePerson('queue-subject', subjHh.id, { dateOfBirth: ADULT_DOB });
        const personBg = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', subjectPersonId: subject.id, orgMembershipId: null, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW') },
        });
        // Subject whose household carries no name — the render must fall back to
        // "No household on file" rather than blank (Person.householdId is required,
        // so an empty-name household is the real "no household context" case).
        // name is NOT NULL; "" is the empty sentinel and the render's falsy check
        // (`household?.name ? … : "No household on file"`) treats it like a missing name.
        const orphan = await makePerson('queue-orphan', await householdWithLead(fixtureClient, { name: "" }), { dateOfBirth: ADULT_DOB });
        const orphanBg = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', subjectPersonId: orphan.id, orgMembershipId: null, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW') },
        });

        // Before submit: neither is listed/counted.
        let ids = await eligibleReviewProcessIds(rev1);
        expect(ids).not.toContain(personBg.id);
        expect(ids).not.toContain(orphanBg.id);

        // Submit both (idempotent open already exists → just marks bgConsentAt).
        await submitPersonBgForReview(subject.id, board);
        await submitPersonBgForReview(orphan.id, board);

        ids = await eligibleReviewProcessIds(rev1);
        expect(ids).toContain(personBg.id);
        expect(ids).toContain(orphanBg.id);

        // The GET renders the subject identity + household context, and never blanks.
        as(rev1, { isBackgroundCheckReviewer: true });
        const data = await (await REVIEW_QUEUE(getReq())).json();
        const rows: Array<{ id: number; subjectPerson: { name: string; household: { name: string | null } | null } | null }> = data.queue;
        const withHh = rows.find((r) => r.id === personBg.id);
        const noHh = rows.find((r) => r.id === orphanBg.id);
        expect(withHh?.subjectPerson?.name).toBe('queue-subject');
        expect(withHh?.subjectPerson?.household?.name).toBe(`${TAG} queueSubjHh`);
        expect(noHh?.subjectPerson?.name).toBe('queue-orphan');
        expect(noHh?.subjectPerson?.household?.name).toBe(""); // empty-name household → "No household on file"
    });

    it('end-to-end: submit → two distinct reviewers attest → only the subject is stamped → dashboard clears', async () => {
        const hh = await makeHousehold('e2eHh');
        const subject = await makePerson('e2e-subject', hh.id, { dateOfBirth: ADULT_DOB });
        await attachToProgram('e2e', subject.id);
        // A household-mate with no check — the subject-scoped clear must not touch them.
        const mate = await makePerson('e2e-mate', hh.id, { dateOfBirth: ADULT_DOB });
        await prisma.person.update({ where: { id: mate.id }, data: { isHouseholdLead: true } });

        const needsCheck = async () => {
            const { needingCheck } = await peopleOwingCheck(prisma, await loadCompliancePolicy(prisma, await orgToday(new Date())));
            return needingCheck.some((p) => p.personId === subject.id);
        };

        // Before: the subject is on the dashboard's PERSON_BG_NEEDED list.
        expect(await needsCheck()).toBe(true);

        // Submit, then two distinct-household reviewers attest.
        await submitPersonBgForReview(subject.id, board);
        const proc = await personBgFor(subject.id);
        await attest(rev1, proc!.id, { result: 'APPROVE' });
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: proc!.id } }))?.status).toBe('PENDING_BG_REVIEW');
        await attest(rev2, proc!.id, { result: 'APPROVE' });

        const after = await prisma.orgMembershipProcess.findUnique({ where: { id: proc!.id } });
        expect(after?.bgClearedAt).not.toBeNull();
        expect(after?.status).toBe('ACTIVE');

        // Only the subject is stamped; the household-mate is untouched.
        expect((await prisma.person.findUnique({ where: { id: subject.id } }))?.lastBackgroundCheck).not.toBeNull();
        expect((await prisma.person.findUnique({ where: { id: mate.id } }))?.lastBackgroundCheck).toBeNull();

        // After: the subject has dropped off the dashboard PERSON_BG_NEEDED list.
        expect(await needsCheck()).toBe(false);
    });
});
