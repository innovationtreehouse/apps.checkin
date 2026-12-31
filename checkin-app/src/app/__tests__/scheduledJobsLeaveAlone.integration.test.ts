/**
 * @jest-environment node
 */
/**
 * What the nightly and lifecycle-reconcile jobs leave alone. Both jobs run once over
 * data that is due for each change, and each case then shows the change was not made,
 * and where a person's act makes it, that the act still does.
 */
import { GET as NIGHTLY } from '@/app/api/cron/nightly/route';
import { GET as LIFECYCLE } from '@/app/api/cron/lifecycle-reconcile/route';
import { POST as OPEN_RENEWALS } from '@/app/api/settings/membership/bulk-open-renewals/route';
import { POST as CLOSE_APPLICATION } from '@/app/api/membership-ops/applications/archive/route';
import { GET as APPLICATIONS } from '@/app/api/membership-ops/applications/route';
import { ToolLevel } from '@/generated/prisma/client';
import { orgToday } from '@/lib/appSettings';
import { isMembershipLapsed } from '@/lib/membership/lapsed';
import { openPersonBgForNewMember } from '@/lib/membership/personBgTriggers';
import { membershipYearCycle } from '@/lib/membership/renewal';
import { membershipValidThrough } from '@/lib/orgMembership';
import { toolNameFields } from '@/lib/shop/toolName';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { fixtureProgramName } from '@/test-helpers/programName';
import { deleteMembershipsWithDependents, deletePeopleWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'scheduled-jobs-leave-alone-test';
const DAY = 86_400_000;
const LONG_AGO = new Date('2020-10-01T12:00:00Z');
const LEVELS = Object.values(ToolLevel);

const cronReq = (job: string) =>
    new Request(`http://localhost:4000/api/cron/${job}`, { headers: { authorization: 'Bearer test-secret' } });
const post = (body: unknown = {}) =>
    new Request('http://localhost:4000/x', { method: 'POST', body: JSON.stringify(body) }) as never;

describe('scheduled jobs leave standing records alone', () => {
    let restoreBoardSettings: () => Promise<void>;
    let previousYearRow: { membershipYear: number; shopifyVariantId: string; productUrl: string | null } | null = null;
    let comingYear: number;
    let maxProcessId = 0;
    let maxAuditId = 0;
    let maxCloseId = 0;
    let boardId: number;
    let openVisitId: number;
    let certifiedId: number;
    let quietId: number, lapsedId: number, emptyId: number;
    let dueMembershipId: number;
    let uncheckedIds: number[];
    let openReviewId: number;
    let unfinishedMembershipId: number;
    let unfinishedRenewalId: number, boardClosedRenewalId: number;
    let nightly: { success: boolean; facilityClose: { checkedOutCount: number } };
    let lifecycle: { success: boolean; scanned: number };

    async function household(label: string, status: 'ACTIVE' | 'REVOKED' = 'ACTIVE') {
        const hh = await prisma.household.create({ data: { name: `${label} ${TAG}` } });
        const membership = await fixtureClient.orgMembership.create({ data: { householdId: hh.id, status, memberSince: LONG_AGO } });
        return { householdId: hh.id, membershipId: membership.id };
    }

    const person = (label: string, householdId: number, data: { dateOfBirth?: Date; isDeclaredAdult?: boolean; lastBackgroundCheck?: Date; isHouseholdLead?: boolean } = { isDeclaredAdult: true }) =>
        fixtureClient.person.create({ data: { name: `${label} ${TAG}`, email: `${label}-${TAG}@example.com`, householdId, ...data } });

    const reviewState = (id: number) =>
        prisma.orgMembershipProcess.findUniqueOrThrow({
            where: { id },
            select: { status: true, createdAt: true, stageEnteredAt: true, archivedAt: true, bgClearedAt: true, blockedAt: true },
        });

    const statusOf = async (id: number) =>
        (await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

    /** A renewal the household never finished, for the year before the one coming. */
    async function unfinishedRenewal(label: string) {
        const { householdId, membershipId } = await household(label);
        await person(label, householdId, { isDeclaredAdult: true, isHouseholdLead: true });
        const renewal = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: membershipId, kind: 'RENEWAL', membershipYear: comingYear - 1, ...applicationTracks('RENEWAL', 'PENDING_RENEWAL'), createdAt: LONG_AGO, stageEnteredAt: LONG_AGO },
        });
        return { membershipId, renewalId: renewal.id };
    }

    const listedApplications = async (): Promise<number[]> => {
        const res = await APPLICATIONS(new Request('http://localhost:4000/api/membership-ops/applications') as never);
        expect(res.status).toBe(200);
        return ((await res.json()) as { processes: { id: number }[] }).processes.map((p) => p.id);
    };

    const openedSince = (kind: 'RENEWAL' | 'PERSON_BG') =>
        prisma.orgMembershipProcess.findMany({ where: { kind, id: { gt: maxProcessId } }, select: { subjectPersonId: true, orgMembershipId: true, status: true } });

    async function wipe() {
        const ids = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
        const people = (await prisma.person.findMany({ where: { householdId: { in: ids } }, select: { id: true } })).map((p) => p.id);
        await prisma.emailOutbox.deleteMany({ where: { recipientPersonId: { in: people } } });
        await prisma.toolStatus.deleteMany({ where: { personId: { in: people } } });
        await prisma.tool.deleteMany({ where: { name: { contains: TAG } } });
        await prisma.visit.deleteMany({ where: { personId: { in: people } } });
        await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: people } } });
        await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
        await deletePeopleWithDependents(fixtureClient, { householdId: { in: ids } });
        await prisma.household.deleteMany({ where: { id: { in: ids } } });
    }

    beforeAll(async () => {
        process.env.CRON_SECRET = 'test-secret';
        await wipe();
        restoreBoardSettings = await snapshotBoardSettings();
        maxAuditId = (await prisma.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } }))?.id ?? 0;
        maxCloseId = (await prisma.facilityClose.findFirst({ orderBy: { id: 'desc' }, select: { id: true } }))?.id ?? 0;

        // Thirty days before the year turns, so the renewal window is open, with the coming year on sale.
        const turn = new Date(Date.now() + 30 * DAY);
        const settings = { orgMembershipYearBoundary: new Date(Date.UTC(2000, turn.getUTCMonth(), turn.getUTCDate())), bgRecheckMonths: 12 };
        await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...settings }, update: settings });
        comingYear = membershipYearCycle(settings.orgMembershipYearBoundary, new Date()).cycleStart.getUTCFullYear();
        previousYearRow = await prisma.membershipYearVariant.findUnique({ where: { membershipYear: comingYear } });
        const variant = { shopifyVariantId: '990000000004660' };
        await prisma.membershipYearVariant.upsert({ where: { membershipYear: comingYear }, create: { membershipYear: comingYear, ...variant }, update: variant });

        const boardHousehold = await household('board');
        boardId = (await person('board', boardHousehold.householdId, { isDeclaredAdult: true, isHouseholdLead: true })).id;
        openVisitId = (await prisma.visit.create({ data: { personId: boardId, arrivedAt: new Date(Date.now() - DAY / 12) } })).id;

        // No visit since 2020, holding every level on tools of their own, each recorded then.
        const quiet = await household('quiet');
        quietId = quiet.householdId;
        dueMembershipId = quiet.membershipId;
        certifiedId = (await person('certified', quietId, { isDeclaredAdult: true, isHouseholdLead: true })).id;
        await prisma.visit.create({ data: { personId: certifiedId, arrivedAt: LONG_AGO, departedAt: new Date(LONG_AGO.getTime() + DAY / 24) } });
        for (const level of LEVELS) {
            const tool = await prisma.tool.create({ data: toolNameFields(`${level} ${TAG}`) });
            await prisma.toolStatus.create({ data: { personId: certifiedId, toolId: tool.id, level } });
            await prisma.auditLog.create({
                data: { actorId: boardId, action: 'CREATE', tableName: 'ToolStatus', affectedEntityId: certifiedId, secondaryAffectedEntity: tool.id, newData: { level }, timestamp: LONG_AGO },
            });
        }

        // Last paid for 2020, so its membership has lapsed.
        const lapsed = await household('lapsed');
        lapsedId = lapsed.householdId;
        await person('lapsed', lapsedId, { isDeclaredAdult: true, isHouseholdLead: true });
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: lapsed.membershipId, kind: 'INITIAL', membershipYear: 2020, appliesToYear: 2020, ...applicationTracks('INITIAL', 'ACTIVE', { at: LONG_AGO }) },
        });
        emptyId = (await household('empty', 'REVOKED')).householdId;

        // In a running program: never checked, checked too long ago, and 18 since yesterday.
        const attached = await household('attached');
        await person('attached-lead', attached.householdId, { isDeclaredAdult: true, isHouseholdLead: true });
        const now = new Date();
        const eighteenYesterday = new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate() - 1));
        uncheckedIds = [
            (await person('never-checked', attached.householdId)).id,
            (await person('check-lapsed', attached.householdId, { isDeclaredAdult: true, lastBackgroundCheck: LONG_AGO })).id,
            (await person('just-eighteen', attached.householdId, { dateOfBirth: eighteenYesterday })).id,
        ];
        const program = await prisma.program.create({
            data: { ...fixtureProgramName(`Program ${TAG}`), leadMentorId: boardId, appliesToYear: now.getUTCFullYear(), startAt: new Date(now.getTime() - 30 * DAY), endAt: new Date(now.getTime() + 30 * DAY) },
        });
        for (const personId of uncheckedIds) await fixtureClient.programParticipant.create({ data: { programId: program.id, personId } });

        ({ membershipId: unfinishedMembershipId, renewalId: unfinishedRenewalId } = await unfinishedRenewal('unfinished'));
        boardClosedRenewalId = (await unfinishedRenewal('board-closed')).renewalId;

        const reviewed = await household('reviewed');
        const subject = await person('reviewed', reviewed.householdId, { isDeclaredAdult: true, isHouseholdLead: true });
        openReviewId = (await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', subjectPersonId: subject.id, ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), createdAt: LONG_AGO, stageEnteredAt: LONG_AGO },
        })).id;
        maxProcessId = openReviewId;

        const nightlyRes = await NIGHTLY(cronReq('nightly'));
        expect(nightlyRes.status).toBe(200);
        nightly = await nightlyRes.json();
        const lifecycleRes = await LIFECYCLE(cronReq('lifecycle-reconcile'));
        expect(lifecycleRes.status).toBe(200);
        lifecycle = await lifecycleRes.json();
    });

    beforeEach(() => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isSysadmin: false, isBoardMember: true } });
    });

    afterAll(async () => {
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { gt: maxProcessId } } });
        await wipe();
        await prisma.facilityClose.deleteMany({ where: { id: { gt: maxCloseId } } });
        await prisma.auditLog.deleteMany({ where: { id: { gt: maxAuditId } } });
        await prisma.lifecycleDriftReport.deleteMany({});
        await prisma.membershipYearVariant.deleteMany({ where: { membershipYear: comingYear } });
        if (previousYearRow) await prisma.membershipYearVariant.create({ data: previousYearRow });
        await restoreBoardSettings();
    });

    // Every case below rests on this one: a job that did nothing would leave everything alone.
    it('the jobs did their own work: the open visit is closed and the applications were scanned', async () => {
        expect(nightly.success).toBe(true);
        expect(nightly.facilityClose.checkedOutCount).toBeGreaterThanOrEqual(1);
        expect((await prisma.visit.findUniqueOrThrow({ where: { id: openVisitId } })).departedVia).toBe('AUTO_CLOSE');
        expect(lifecycle.success).toBe(true);
        expect(lifecycle.scanned).toBeGreaterThanOrEqual(2);
    });

    it('a certification recorded years ago keeps its level, whichever level it is', async () => {
        const held = await prisma.toolStatus.findMany({ where: { personId: certifiedId }, select: { level: true } });
        expect(held.map((s) => s.level).sort()).toEqual([...LEVELS].sort());
    });

    it('a quiet, a lapsed and an empty household are not archived', async () => {
        for (const id of [quietId, lapsedId, emptyId]) {
            expect((await prisma.household.findUniqueOrThrow({ where: { id }, select: { archivedAt: true } })).archivedAt).toBeNull();
        }
    });

    it('a lapsed household keeps its ACTIVE membership, for the Board to end', async () => {
        expect(isMembershipLapsed(await membershipValidThrough(lapsedId), await orgToday())).toBe(true);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { householdId: lapsedId } })).status).toBe('ACTIVE');
    });

    it("no person's background check opens for people who are due one, until a first membership activates", async () => {
        expect(await openedSince('PERSON_BG')).toEqual([]);

        const { householdId } = await prisma.person.findUniqueOrThrow({ where: { id: uncheckedIds[0] }, select: { householdId: true } });
        await openPersonBgForNewMember(householdId, new Date());
        expect((await openedSince('PERSON_BG')).map((p) => p.subjectPersonId).sort()).toEqual([...uncheckedIds].sort());
    });

    it('a check review left open for years stays open until the Board closes it', async () => {
        expect(await reviewState(openReviewId)).toEqual({
            status: 'PENDING_BG_REVIEW', createdAt: LONG_AGO, stageEnteredAt: LONG_AGO, archivedAt: null, bgClearedAt: null, blockedAt: null,
        });

        expect((await CLOSE_APPLICATION(post({ processId: openReviewId }))).status).toBe(200);
        expect((await reviewState(openReviewId)).status).toBe('ARCHIVED');
    });

    it('a renewal the household never finished stays open and listed until the Board closes it', async () => {
        for (const id of [unfinishedRenewalId, boardClosedRenewalId]) expect(await statusOf(id)).toBe('PENDING_RENEWAL');
        expect(await listedApplications()).toEqual(expect.arrayContaining([unfinishedRenewalId, boardClosedRenewalId]));

        expect((await CLOSE_APPLICATION(post({ processId: boardClosedRenewalId }))).status).toBe(200);
        expect(await statusOf(boardClosedRenewalId)).toBe('ARCHIVED');
        const listed = await listedApplications();
        expect(listed).toContain(unfinishedRenewalId);
        expect(listed).not.toContain(boardClosedRenewalId);
    });

    it('no renewal opens inside the renewal window until someone presses "Open renewals"', async () => {
        expect(await openedSince('RENEWAL')).toEqual([]);

        expect((await OPEN_RENEWALS(post())).status).toBe(200);
        expect(await openedSince('RENEWAL')).toContainEqual({ orgMembershipId: dueMembershipId, subjectPersonId: null, status: 'PENDING_RENEWAL' });

        // Opening the next year's renewals is what closes one the household never finished.
        expect(await statusOf(unfinishedRenewalId)).toBe('ARCHIVED');
        expect(await openedSince('RENEWAL')).toContainEqual({ orgMembershipId: unfinishedMembershipId, subjectPersonId: null, status: 'PENDING_RENEWAL' });
    });
});
