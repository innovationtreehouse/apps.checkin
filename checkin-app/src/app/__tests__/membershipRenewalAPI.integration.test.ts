/**
 * @jest-environment node
 */
/**
 * Integration tests for renewal: the renewal sweep, beginRenewal (3-yr BG rule),
 * and the renewal background-review path reusing the 2-of-N flow.
 */

import { runRenewalSweep, beginRenewal, beginRenewalForUser, createRenewalProcess, nextBoundary, monthsBefore } from '@/lib/membership/renewal';
import { attest } from '@/lib/membership/review';
import { markContractSigned } from '@/lib/membership/external';
import { markCheckStarted } from '@/lib/membership/checkStarted';
import { markNotRenewing } from '@/lib/membership/notRenewing';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';

import { testMembershipYear } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'renewal-test';

describe('Membership renewal', () => {
    let restoreBoardSettings: () => Promise<void> = async () => {};
    let rev1: number, rev2: number;
    // The sweep is global; track where we started so afterAll can remove every
    // process this test opened (including renewals on other suites' memberships).
    let preMaxProcessId = 0;
    // The sweeps below run inside the 2026-2027 window, which opens only with a product for 2026.
    const SWEEP_YEAR = 2026;
    let prevSweepYearRow: { membershipYear: number; shopifyVariantId: string; productUrl: string | null } | null = null;

    async function makeActiveMembership(label: string, parentBg: Date | null, leadEmail?: string) {
        const hh = await prisma.household.create({ data: { name: `${label} ${TAG}` } });
        // The guardian is a household lead (drives the 3-yr BG-freshness check).
        const parent = await fixtureClient.person.create({ data: { name: `${label} Parent`, isHouseholdLead: true, householdId: hh.id, email: leadEmail, lastBackgroundCheck: parentBg ?? undefined } });
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'ACTIVE' } });
        return { householdId: hh.id, orgMembershipId: m.id, leadEmail, leadId: parent.id };
    }

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { OR: [{ name: { contains: TAG } }, { householdMembers: { some: { email: { contains: TAG } } } }] }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            const processes = { OR: [{ orgMembership: { householdId: { in: ids } } }, { requestedForHouseholdId: { in: ids } }] };
            await prisma.backgroundCheckAttestation.deleteMany({ where: { process: processes } });
            await deleteProcessesWithDependents(fixtureClient, { where: processes });
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
        await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
        await prisma.emailOutbox.deleteMany({ where: { templateKey: 'board.notRenewing', html: { contains: TAG } } });
    }

    // A real Treehouse-style interval (~2.6yr) so the BG-freshness rule has a configured value.
    const BG_RECHECK_MONTHS = 31;

    async function setBoundary(date: Date | null) {
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, standardMembershipFeeCents: 0, volunteerMembershipFeeCents: 0, orgMembershipYearBoundary: date, bgRecheckMonths: BG_RECHECK_MONTHS },
            update: { orgMembershipYearBoundary: date, bgRecheckMonths: BG_RECHECK_MONTHS },
        });
    }

    beforeAll(async () => {
        const maxRow = await prisma.orgMembershipProcess.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
        preMaxProcessId = maxRow?.id ?? 0;
        restoreBoardSettings = await snapshotBoardSettings();
        prevSweepYearRow = await prisma.membershipYearVariant.findUnique({ where: { membershipYear: SWEEP_YEAR } });
        await prisma.membershipYearVariant.upsert({
            where: { membershipYear: SWEEP_YEAR },
            create: { membershipYear: SWEEP_YEAR, shopifyVariantId: '990000000002655' },
            update: { shopifyVariantId: '990000000002655' },
        });
        await wipe();
        const r1 = await fixtureClient.person.create({ data: { email: `rev1-${TAG}@example.com`, name: 'Rev1', isBackgroundCheckReviewer: true, roles: roleRows({ isBackgroundCheckReviewer: true }), isHouseholdLead: true, household: { create: { name: `Rev1 HH ${TAG}` } } } });
        rev1 = r1.id;
        rev2 = (await fixtureClient.person.create({ data: { email: `rev2-${TAG}@example.com`, name: 'Rev2', isBackgroundCheckReviewer: true, roles: roleRows({ isBackgroundCheckReviewer: true }), isHouseholdLead: true, household: { create: { name: `Rev2 HH ${TAG}` } } } })).id;
    });

    afterAll(async () => {
        // Remove every process (and its attestations) this test's global sweeps opened.
        await prisma.backgroundCheckAttestation.deleteMany({ where: { processId: { gt: preMaxProcessId } } });
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { gt: preMaxProcessId } } });
        await wipe();
        await prisma.membershipYearVariant.deleteMany({ where: { membershipYear: SWEEP_YEAR } });
        if (prevSweepYearRow) await prisma.membershipYearVariant.create({ data: prevSweepYearRow });
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    it('nextBoundary rolls to next year when the date has passed', () => {
        const boundary = new Date(Date.UTC(2020, 7, 1)); // Aug 1
        const now = new Date(Date.UTC(2026, 8, 15)); // Sep 15 2026 (past Aug 1)
        expect(nextBoundary(boundary, now).getUTCFullYear()).toBe(2027);
    });

    it('does nothing outside the renewal window', async () => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1))); // Aug 1
        const res = await runRenewalSweep(new Date(Date.UTC(2026, 0, 1))); // Jan — far from Aug
        expect(res.opened).toBe(0);
    });

    it('opens a PENDING_RENEWAL process within the window, once, without emailing (the machine never emails)', async () => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1))); // Aug 1
        const m = await makeActiveMembership('Due', null, `due-lead-${TAG}@example.com`);
        const now = new Date(Date.UTC(2026, 6, 1)); // Jul 1 — within 2 months before Aug 1

        const { sendEmail } = jest.requireMock('@/lib/email') as { sendEmail: jest.Mock };
        sendEmail.mockClear();

        const first = await runRenewalSweep(now);
        expect(first.opened).toBeGreaterThanOrEqual(1);
        const proc = await prisma.orgMembershipProcess.findFirst({ where: { orgMembershipId: m.orgMembershipId } });
        expect(proc?.status).toBe('PENDING_RENEWAL');
        expect(proc?.kind).toBe('RENEWAL');

        // The sweep never reminds — the settings/outreach page is the only send surface.
        expect(sendEmail).not.toHaveBeenCalled();

        const second = await runRenewalSweep(now);
        const count = await prisma.orgMembershipProcess.count({ where: { orgMembershipId: m.orgMembershipId } });
        expect(count).toBe(1); // not duplicated
        expect(second).toBeDefined();
    });

    it("opens the renewal of a household that said it won't renew, and leaves its membership as it was", async () => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1))); // Aug 1
        const m = await makeActiveMembership('NotRenewing', null);
        await fixtureClient.person.update({ where: { id: m.leadId }, data: { isDeclaredAdult: true } });
        await markNotRenewing(m.leadId, new Date(Date.UTC(2026, 3, 1))); // Apr 1, before the window opens
        const before = await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.orgMembershipId } });
        expect(before).toMatchObject({ status: 'ACTIVE', notRenewingYear: SWEEP_YEAR });

        await runRenewalSweep(new Date(Date.UTC(2026, 6, 1))); // Jul 1, inside the window

        expect(await prisma.orgMembershipProcess.findMany({ where: { orgMembershipId: m.orgMembershipId } }))
            .toMatchObject([{ kind: 'RENEWAL', status: 'PENDING_RENEWAL', membershipYear: SWEEP_YEAR }]);
        expect(await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.orgMembershipId } })).toEqual(before);
    });

    it('does not re-open for a household already renewed this cycle (terminal RENEWAL in-window)', async () => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1))); // Aug 1
        const now = new Date(Date.UTC(2026, 6, 1)); // Jul 1 — within the window
        const m = await makeActiveMembership('Renewed', null, `renewed-lead-${TAG}@example.com`);
        // A completed renewal this cycle (early finisher, or the admin coming-year
        // override): terminal ACTIVE RENEWAL recording the live year.
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: m.orgMembershipId, kind: 'RENEWAL', membershipYear: 2026, ...applicationTracks('RENEWAL', 'ACTIVE'), stageEnteredAt: now, appliesToYear: 2026 },
        });

        await runRenewalSweep(now);

        // No fresh PENDING_RENEWAL opened — the terminal row counts as handled.
        const opened = await prisma.orgMembershipProcess.findFirst({
            where: { orgMembershipId: m.orgMembershipId, status: 'PENDING_RENEWAL' },
        });
        expect(opened).toBeNull();
        const count = await prisma.orgMembershipProcess.count({ where: { orgMembershipId: m.orgMembershipId } });
        expect(count).toBe(1);
    });

    it.each([
        ['the year in progress', 2025],
        ['no year', null],
    ])('opens a renewal for a process cleared in-window that records %s', async (_name, appliesToYear) => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1))); // Aug 1
        const now = new Date(Date.UTC(2026, 6, 1)); // Jul 1 — within the window
        const m = await makeActiveMembership(`Cleared ${appliesToYear}`, null, `cleared-${appliesToYear}-lead-${TAG}@example.com`);
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: m.orgMembershipId, kind: 'INITIAL', membershipYear: testMembershipYear(new Date(Date.UTC(2000, 7, 1))), ...applicationTracks('INITIAL', 'ACTIVE'), stageEnteredAt: now, appliesToYear },
        });

        await runRenewalSweep(now);

        const opened = await prisma.orgMembershipProcess.findFirst({
            where: { orgMembershipId: m.orgMembershipId, status: 'PENDING_RENEWAL' },
        });
        expect(opened).not.toBeNull();
    });

    it('beginRenewal with a valid parent background check: re-sign only — bgClearedAt stamped, signature opens payment', async () => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1)));
        const m = await makeActiveMembership('Fresh', new Date()); // recent background check
        const proc = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.orgMembershipId, kind: 'RENEWAL', membershipYear: testMembershipYear(new Date(Date.UTC(2000, 7, 1))), ...applicationTracks('RENEWAL', 'PENDING_RENEWAL') } });
        const out = await beginRenewal(proc.id, m.leadId);
        // A fresh agreement is signed every cycle; the still-valid background check is
        // pre-cleared, so the signature alone opens payment.
        expect(out.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(out.bgClearedAt).not.toBeNull();

        await markContractSigned(proc.id);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: proc.id } }))?.status).toBe('PENDING_PAYMENT');
    });

    it('beginRenewal with an expired background check requires signature + a lead\'s check started; payment opens; review clears in parallel', async () => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1)));
        const m = await makeActiveMembership('Stale', null); // no background check on record
        const proc = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.orgMembershipId, kind: 'RENEWAL', membershipYear: testMembershipYear(new Date(Date.UTC(2000, 7, 1))), ...applicationTracks('RENEWAL', 'PENDING_RENEWAL') } });
        const out = await beginRenewal(proc.id, m.leadId);
        // Same external step as a new applicant — the member must sign a fresh
        // agreement AND start their check; nothing sits in the review queue yet.
        expect(out.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(out.bgClearedAt).toBeNull();
        await expect(attest(rev1, proc.id, { result: 'APPROVE', subjectPersonIds: [m.leadId] })).rejects.toMatchObject({ code: 'wrong_phase' });

        // A started check alone is not enough — the renewal re-signs the agreement too.
        await markCheckStarted(m.leadId, m.leadId);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: proc.id } }))?.status).toBe('PENDING_EXTERNAL_ACTION');

        // Signature lands → payment opens; the 2-of-N review runs in parallel:
        // 2 approvals keep it at PENDING_PAYMENT (unpaid) rather than blocking it.
        await markContractSigned(proc.id);
        expect((await prisma.orgMembershipProcess.findUnique({ where: { id: proc.id } }))?.status).toBe('PENDING_PAYMENT');

        // The mark opened the lead's check review; the review clears the lead and the renewal.
        const review = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'PERSON_BG', requestedForHouseholdId: m.householdId } });
        await attest(rev1, review.id, { result: 'APPROVE', subjectPersonIds: [m.leadId] });
        const final = await attest(rev2, review.id, { result: 'APPROVE' });
        expect(final.status).toBe('ACTIVE');
        const renewal = await prisma.orgMembershipProcess.findUnique({ where: { id: proc.id } });
        expect(renewal?.status).toBe('PENDING_PAYMENT');
        expect(renewal?.bgClearedAt).not.toBeNull();
    });

    it('a renewal opened for a household holding a rejected check review is blocked by it when the lead confirms', async () => {
        await setBoundary(new Date(Date.UTC(2000, 7, 1)));
        // The lead's own check is valid, so only the other adult's rejection can hold the renewal.
        const m = await makeActiveMembership('Rejected', new Date());
        const adult = await fixtureClient.person.create({ data: { name: `Rejected Adult ${TAG}`, householdId: m.householdId } });
        const review = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', subjectPersonId: adult.id, ...applicationTracks('PERSON_BG', 'BLOCKED'), bgConsentAt: new Date() },
        });
        const renewal = await createRenewalProcess(m.orgMembershipId, testMembershipYear(new Date(Date.UTC(2000, 7, 1))));

        const out = await beginRenewalForUser(m.leadId);

        expect(out).toMatchObject({ id: renewal!.id, status: 'BLOCKED', bgClearedAt: null });
        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: renewal!.id }, orderBy: { id: 'desc' } });
        expect(audit.newData).toMatchObject({ status: 'BLOCKED', blockingReviewIds: [review.id] });
        // The hold is on the renewal; the household is still a member.
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.orgMembershipId } })).status).toBe('ACTIVE');
    });

    it('beginRenewal begun after the boundary measures the check at the start of the year the renewal opened for', async () => {
        // The boundary passed 30 days ago; the renewal opened 10 days before it. The
        // lead's check is valid at that boundary but not at the next one.
        const day = 86_400_000;
        const today = new Date();
        const passed = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - 30 * day);
        await setBoundary(passed);
        const checkedOn = new Date(monthsBefore(passed, BG_RECHECK_MONTHS).getTime() + 5 * day);
        const m = await makeActiveMembership('Late', checkedOn);
        const proc = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: m.orgMembershipId, kind: 'RENEWAL', membershipYear: passed.getUTCFullYear(), ...applicationTracks('RENEWAL', 'PENDING_RENEWAL'), createdAt: new Date(passed.getTime() - 10 * day) },
        });
        const out = await beginRenewal(proc.id, m.leadId);
        expect(out.status).toBe('PENDING_EXTERNAL_ACTION');
        expect(out.bgClearedAt).not.toBeNull();
    });
});
