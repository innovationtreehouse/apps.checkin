/**
 * @jest-environment node
 */
/**
 * The compliance report's lists, one case each, called on the real database with a
 * fixed org day and no session.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { peopleAwaitingAgreement, peopleFreeTimeWithoutAgreement } from '@/lib/membership/compliance/agreements';
import { complianceHouseholds, failingCheckHouseholds, householdReasons, stuckAtClearanceHouseholds } from '@/lib/membership/compliance/households';
import { peopleOwingCheck, peopleWithDisputedCheck } from '@/lib/membership/compliance/people';
import { loadCompliancePolicy, type CompliancePolicy } from '@/lib/membership/compliance/policy';
import { blanketStampedChecks, mergeInheritedChecks } from '@/lib/membership/compliance/unnamedChecks';
import { calendarDay, dayStartIn } from '@/lib/time';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

const TAG = 'compliance-report-lib-test';
const TODAY = new Date('2026-11-30T00:00:00.000Z');
const BOUNDARY = new Date('2000-09-01T00:00:00.000Z');
const ADULT_DOB = new Date('1985-01-01T00:00:00.000Z');
const STALE_CHECK = new Date('2021-01-01T00:00:00.000Z');
const FRESH_CHECK = new Date('2026-11-01T00:00:00.000Z');
const CLEARED_AT = new Date('2026-07-15T12:00:00.000Z');

/** A household with no membership gets a lead of its own; the people of one with a membership name theirs. */
async function makeHousehold(slug: string, status?: 'ACTIVE' | 'REVOKED' | 'DENIED' | 'NONE') {
    if (!status) return { householdId: await householdWithLead(fixtureClient, { name: `${TAG} ${slug}` }), membershipId: null };
    const household = await prisma.household.create({ data: { name: `${TAG} ${slug}` } });
    const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status } });
    return { householdId: household.id, membershipId: membership.id };
}

async function makePerson(slug: string, householdId: number, data: { lead?: boolean; dateOfBirth?: Date | null; lastBackgroundCheck?: Date | null } = {}) {
    const person = await fixtureClient.person.create({
        data: {
            email: `${slug}-${TAG}@example.com`,
            name: `${slug} person`,
            phone: '5551234567',
            householdId,
            isHouseholdLead: data.lead ?? false,
            dateOfBirth: data.dateOfBirth === undefined ? ADULT_DOB : data.dateOfBirth,
            lastBackgroundCheck: data.lastBackgroundCheck ?? null,
        },
    });
    return person.id;
}

async function cleanup() {
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const hhIds = hhs.map((h) => h.id);
    const people = await prisma.person.findMany({ where: { OR: [{ email: { contains: TAG } }, { householdId: { in: hhIds } }] }, select: { id: true } });
    const personIds = people.map((p) => p.id);
    const processes = { OR: [{ orgMembership: { householdId: { in: hhIds } } }, { subjectPersonId: { in: personIds } }] };
    const processIds = (await prisma.orgMembershipProcess.findMany({ where: processes, select: { id: true } })).map((p) => p.id);
    await prisma.personMerge.deleteMany({ where: { toId: { in: personIds } } });
    await prisma.visit.deleteMany({ where: { personId: { in: personIds } } });
    const programs = { name: { contains: TAG } };
    await fixtureClient.programParticipant.deleteMany({ where: { program: programs } });
    await prisma.program.deleteMany({ where: programs });
    await prisma.auditLog.deleteMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } } });
    await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: hhIds } });
    await prisma.person.deleteMany({ where: { id: { in: personIds } } });
    await prisma.household.deleteMany({ where: { id: { in: hhIds } } });
}

describe('compliance report library', () => {
    let restoreBoardSettings: () => Promise<void> = async () => {};
    let policy: CompliancePolicy;
    const id: Record<string, number> = {};

    beforeAll(async () => {
        await cleanup();
        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, bgRecheckMonths: 12, orgMembershipYearBoundary: BOUNDARY },
            update: { bgRecheckMonths: 12, orgMembershipYearBoundary: BOUNDARY },
        });
        policy = await loadCompliancePolicy(prisma, TODAY);

        // Households: a stale and a fresh ACTIVE one, a revoked and a denied one, one stuck at
        // clearance, and a revoked one that applied again, paid and waits for its check.
        const stale = await makeHousehold('stale', 'ACTIVE');
        id.staleHh = stale.householdId;
        id.staleLead = await makePerson('stale-lead', stale.householdId, { lead: true, lastBackgroundCheck: STALE_CHECK });
        const fresh = await makeHousehold('fresh', 'ACTIVE');
        id.freshHh = fresh.householdId;
        await makePerson('fresh-lead', fresh.householdId, { lead: true, lastBackgroundCheck: FRESH_CHECK });
        id.revokedHh = (await makeHousehold('revoked', 'REVOKED')).householdId;
        id.deniedHh = (await makeHousehold('denied', 'DENIED')).householdId;
        const stuck = await makeHousehold('stuck', 'NONE');
        id.stuckHh = stuck.householdId;
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: stuck.membershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE') } });
        const reapplied = await makeHousehold('reapplied', 'REVOKED');
        id.reappliedHh = reapplied.householdId;
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: reapplied.membershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_BG_CLEARANCE') } });

        // Program people in a non-member household: unchecked, no DOB, and fresh.
        const programHh = await makeHousehold('program');
        id.unchecked = await makePerson('unchecked', programHh.householdId);
        id.noDob = await makePerson('nodob', programHh.householdId, { dateOfBirth: null });
        id.checked = await makePerson('checked', programHh.householdId, { lastBackgroundCheck: FRESH_CHECK });
        const program = await prisma.program.create({ data: { leadMentorId: id.checked, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`${TAG} program`) } });
        id.program = program.id;
        for (const personId of [id.unchecked, id.noDob, id.checked]) await fixtureClient.programParticipant.create({ data: { programId: program.id, personId } });

        // A person whose own check review is blocked.
        const disputedHh = await makeHousehold('disputed');
        id.disputed = await makePerson('disputed', disputedHh.householdId);
        await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', ...applicationTracks('PERSON_BG', 'BLOCKED'), subjectPersonId: id.disputed, bgConsentAt: TODAY } });

        // A household clearance that stamped both leads, consent marked by one of them.
        const stamped = await makeHousehold('stamped', 'NONE');
        id.stampedHh = stamped.householdId;
        id.alex = await makePerson('alex', stamped.householdId, { lead: true, lastBackgroundCheck: CLEARED_AT });
        id.sam = await makePerson('sam', stamped.householdId, { lead: true, lastBackgroundCheck: CLEARED_AT });
        const cleared = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: stamped.membershipId, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), bgConsentAt: CLEARED_AT, bgClearedAt: CLEARED_AT },
        });
        id.clearedProcess = cleared.id;
        await prisma.auditLog.create({ data: { actorId: id.alex, action: 'EDIT', tableName: 'OrgMembershipProcess', affectedEntityId: cleared.id, newData: { bgConsentAt: true } } });

        // A survivor that took a merged-away record's check date.
        const merged = await makeHousehold('merged');
        id.survivor = await makePerson('survivor', merged.householdId, { lastBackgroundCheck: FRESH_CHECK });
        const mergedAway = await makePerson('merged-away', merged.householdId);
        await prisma.personMerge.create({ data: { fromId: mergedAway, toId: id.survivor, snapshot: { name: 'Merged Away', email: null, lastBackgroundCheck: FRESH_CHECK.toISOString() } } });
        await prisma.person.delete({ where: { id: mergedAway } });

        // A member household: an open agreement, and a free-time visitor with none.
        const member = await makeHousehold('member', 'ACTIVE');
        await makePerson('member-lead', member.householdId, { lead: true, lastBackgroundCheck: FRESH_CHECK });
        id.awaiting = await makePerson('awaiting', member.householdId);
        await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_AGREEMENT', subjectPersonId: id.awaiting, ...applicationTracks('PERSON_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), membershipYear: 2026 } });
        id.visitor = await makePerson('visitor', member.householdId);
        const visit = (arrivedAt: Date) => prisma.visit.create({ data: { personId: id.visitor, arrivedAt, departedAt: arrivedAt, associatedEventId: null } });
        await visit(new Date('2026-10-01T18:00:00.000Z'));
        await visit(new Date('2026-11-20T18:00:00.000Z'));
    });

    afterAll(async () => {
        await cleanup();
        await restoreBoardSettings();
    });

    it('reads the set policy on the given day', () => {
        expect(policy).toEqual({ today: TODAY, checkPolicySet: true, boundary: BOUNDARY, bgRecheckMonths: 12, liveYear: 2026 });
    });

    it('lists an ACTIVE household whose lead check is stale, not a fresh one, and none with the policy unset', async () => {
        const failing = await failingCheckHouseholds(prisma, policy);
        expect(failing.get(id.staleHh)).toEqual(['STALE_BG']);
        expect(failing.has(id.freshHh)).toBe(false);
        expect((await failingCheckHouseholds(prisma, { ...policy, checkPolicySet: false })).size).toBe(0);
    });

    it('does not list a household for being revoked or denied', async () => {
        const reasons = await householdReasons(prisma, policy);
        expect(reasons.has(id.revokedHh)).toBe(false);
        expect(reasons.has(id.deniedHh)).toBe(false);
    });

    it('lists a revoked household that applied again, paid and waits for its check', async () => {
        const reasons = await householdReasons(prisma, policy);
        expect([...(reasons.get(id.reappliedHh) ?? [])]).toEqual(['STUCK_BG_CLEARANCE']);
    });

    it('lists a household stuck at clearance', async () => {
        expect(await stuckAtClearanceHouseholds(prisma)).toContain(id.stuckHh);
    });

    it('shapes each household with its reasons, latest lead check and leads', async () => {
        const reasons = await householdReasons(prisma, policy);
        const rows = await complianceHouseholds(prisma, reasons);
        expect(rows.find((h) => h.id === id.staleHh)).toEqual({
            id: id.staleHh,
            name: `${TAG} stale`,
            reasons: ['STALE_BG'],
            lastBackgroundCheck: STALE_CHECK.toISOString(),
            leads: [{ id: id.staleLead, name: 'stale-lead person', phone: '5551234567', email: `stale-lead-${TAG}@example.com` }],
        });
        expect(rows.find((h) => h.id === id.stuckHh)?.reasons).toEqual(['STUCK_BG_CLEARANCE']);
        expect(rows.some((h) => h.id === id.freshHh)).toBe(false);
    });

    it('lists an unchecked program person as needing a check, an unknown age as missing a DOB, and not a checked one', async () => {
        const { needingCheck, missingDob } = await peopleOwingCheck(prisma, policy);
        expect(needingCheck.find((p) => p.personId === id.unchecked)).toMatchObject({ programId: id.program, programName: `${TAG} program`, reason: 'PERSON_BG_NEEDED' });
        expect(missingDob.find((p) => p.personId === id.noDob)).toMatchObject({ reason: 'DOB_MISSING' });
        expect([...needingCheck, ...missingDob].some((p) => p.personId === id.checked)).toBe(false);
        expect(await peopleOwingCheck(prisma, { ...policy, checkPolicySet: false })).toEqual({ needingCheck: [], missingDob: [] });
    });

    it('lists a person whose own check is disputed', async () => {
        expect((await peopleWithDisputedCheck(prisma)).find((p) => p.personId === id.disputed)).toMatchObject({ reason: 'BG_DISPUTED', programId: null });
    });

    it('lists a blanket-stamped clearance with the lead who consented, narrowed by since', async () => {
        const row = (await blanketStampedChecks(prisma, null)).find((r) => r.processId === id.clearedProcess);
        expect(row).toMatchObject({ householdId: id.stampedHh, bgClearedAt: CLEARED_AT.toISOString(), consentRecorded: true });
        expect(row?.leads.find((l) => l.personId === id.alex)?.likelySubject).toBe(true);
        expect(row?.leads.find((l) => l.personId === id.sam)?.likelySubject).toBe(false);
        const after = await blanketStampedChecks(prisma, dayStartIn(calendarDay(2026, 7, 1), 'UTC'));
        expect(after.some((r) => r.processId === id.clearedProcess)).toBe(false);
    });

    it('lists a merge-inherited check date and names the merged-away record', async () => {
        expect((await mergeInheritedChecks(prisma)).find((r) => r.personId === id.survivor)).toEqual({
            personId: id.survivor,
            name: 'survivor person',
            householdId: expect.any(Number),
            lastBackgroundCheck: FRESH_CHECK.toISOString(),
            fromName: 'Merged Away',
        });
    });

    it('lists an open agreement with its year', async () => {
        expect((await peopleAwaitingAgreement(prisma)).find((p) => p.personId === id.awaiting)).toMatchObject({ reason: 'AGREEMENT_OUTSTANDING', agreementYear: 2026 });
    });

    it('lists a free-time visitor with no agreement once, at the latest visit, and not one with an open agreement', async () => {
        const rows = await peopleFreeTimeWithoutAgreement(prisma, policy);
        expect(rows.filter((p) => p.personId === id.visitor)).toEqual([expect.objectContaining({ reason: 'FREE_TIME_WITHOUT_AGREEMENT', lastVisitAt: '2026-11-20T18:00:00.000Z' })]);
        expect(rows.some((p) => p.personId === id.awaiting)).toBe(false);
    });
});
