/**
 * @jest-environment node
 */
/**
 * Integration tests for GET /api/membership-ops/households (list branch):
 * per-household `awaitingPayment` (the coming-year-button gate) and the
 * per-household derived `validUntil` (the boundary closing the live membership year when
 * settled for it, else the one closing the last year it settled, else the one that opened
 * the live year) / `orgMembership.memberSince` date fields.
 */
import { GET } from '@/app/api/membership-ops/households/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { nextBoundary, membershipYearCycle, coveredThrough, grantableYears, liveMembershipYear } from '@/lib/membership/renewal';
import { getServerSession } from 'next-auth/next';
import { testMembershipYear } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'households-grantable-test';

function daysAgo(n: number): Date {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - n);
    return d;
}

async function get(url = 'http://localhost:4000/api/membership-ops/households') {
    return GET(new Request(url, { method: 'GET' }) as unknown as import('next/server').NextRequest);
}

describe('GET /api/membership-ops/households — awaitingPayment + dates', () => {
    const AWAITING_YEAR = testMembershipYear(new Date(Date.UTC(2000, 11, 25)));
    let adminId: number;
    let restoreBoardSettings: () => Promise<void> = async () => {};

    let notStartedHouseholdId: number;
    let grantableHouseholdId: number;
    let staleBgHouseholdId: number;
    let parallelTrackHouseholdId: number;

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            const memberships = await prisma.orgMembership.findMany({ where: { householdId: { in: ids } }, select: { id: true } });
            await deleteProcessesWithDependents(fixtureClient, { where: { orgMembershipId: { in: memberships.map((m) => m.id) } } });
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
        await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
    }

    beforeAll(async () => {
        restoreBoardSettings = await snapshotBoardSettings();
        await wipe();

        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, orgMembershipYearBoundary: new Date(Date.UTC(2000, 11, 25)), bgRecheckMonths: 12 },
            update: { orgMembershipYearBoundary: new Date(Date.UTC(2000, 11, 25)), bgRecheckMonths: 12 },
        });

        adminId = (await fixtureClient.person.create({
            data: { email: `admin-${TAG}@example.com`, name: 'Admin', isSysadmin: true, isHouseholdLead: true, household: { create: { name: `Admin HH ${TAG}` } } },
        })).id;

        // Button-hidden case: only a PENDING_RENEWAL renewal (member hasn't started).
        const notStarted = await fixtureClient.person.create({
            data: { email: `notstarted-${TAG}@example.com`, name: 'Not Started', isHouseholdLead: true, lastBackgroundCheck: daysAgo(30), household: { create: { name: `Not Started HH ${TAG}` } } },
        });
        notStartedHouseholdId = notStarted.householdId;
        const notStartedMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: notStartedHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: notStartedMembership.id, kind: 'RENEWAL', membershipYear: AWAITING_YEAR, ...applicationTracks('RENEWAL', 'PENDING_RENEWAL') } });

        // Button-shown case: PENDING_PAYMENT + bgClearedAt set + a lead with a fresh check.
        const grantable = await fixtureClient.person.create({
            data: { email: `grantable-${TAG}@example.com`, name: 'Grantable Lead', isHouseholdLead: true, lastBackgroundCheck: daysAgo(30), household: { create: { name: `Grantable HH ${TAG}` } } },
        });
        grantableHouseholdId = grantable.householdId;
        const grantableMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: grantableHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: grantableMembership.id, kind: 'RENEWAL', membershipYear: AWAITING_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() } });

        // Stale-lead-BG case: PENDING_PAYMENT + bgClearedAt set, but the lead's own
        // check is stale. Grant comps payment and BG (already cleared on the process)
        // gates ACTIVE — lead freshness does not gate the button, so
        // this IS grantable.
        const staleBg = await fixtureClient.person.create({
            data: { email: `stalebg-${TAG}@example.com`, name: 'Stale Lead', isHouseholdLead: true, lastBackgroundCheck: new Date(Date.UTC(2015, 0, 1)), household: { create: { name: `Stale HH ${TAG}` } } },
        });
        staleBgHouseholdId = staleBg.householdId;
        const staleBgMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: staleBgHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: staleBgMembership.id, kind: 'RENEWAL', membershipYear: AWAITING_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() } });

        // Parallel-track case: PENDING_PAYMENT with bgClearedAt NULL (BG still in review,
        // consent recorded). Under (a) the button shows — grant comps payment and the row
        // settles to PENDING_BG_CLEARANCE, staying INACTIVE until reviewers clear it.
        const parallel = await fixtureClient.person.create({
            data: { email: `parallel-${TAG}@example.com`, name: 'Parallel Lead', isHouseholdLead: true, lastBackgroundCheck: daysAgo(30), household: { create: { name: `Parallel HH ${TAG}` } } },
        });
        parallelTrackHouseholdId = parallel.householdId;
        const parallelMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: parallelTrackHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: parallelMembership.id, kind: 'RENEWAL', membershipYear: AWAITING_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: null, bgConsentAt: new Date() } });
    });

    afterAll(async () => {
        await wipe();
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    it("awaitingPayment is false for a household whose only renewal is PENDING_RENEWAL (not started)", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const res = await get();
        expect(res.status).toBe(200);
        const data = await res.json();
        const h = data.households.find((x: { id: number }) => x.id === notStartedHouseholdId);
        expect(h).toBeDefined();
        expect(h.awaitingPayment).toBe(false);
    });

    it('awaitingPayment is true for PENDING_PAYMENT + bgClearedAt + a lead with a fresh background check', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const res = await get();
        const data = await res.json();
        const h = data.households.find((x: { id: number }) => x.id === grantableHouseholdId);
        expect(h).toBeDefined();
        expect(h.awaitingPayment).toBe(true);
    });

    it('awaitingPayment is true for PENDING_PAYMENT even when the lead background check is stale (grant comps payment; BG still gates ACTIVE)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const res = await get();
        const data = await res.json();
        const h = data.households.find((x: { id: number }) => x.id === staleBgHouseholdId);
        expect(h).toBeDefined();
        expect(h.awaitingPayment).toBe(true);
    });

    it('awaitingPayment is true for a parallel-track renewal (PENDING_PAYMENT, bgClearedAt null, BG in review)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const res = await get();
        const data = await res.json();
        const h = data.households.find((x: { id: number }) => x.id === parallelTrackHouseholdId);
        expect(h).toBeDefined();
        expect(h.awaitingPayment).toBe(true);
    });

    it('a joining application at PENDING_PAYMENT awaits a grant too', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const lead = await fixtureClient.person.create({
            data: { email: `joining-${TAG}@example.com`, name: 'Joining Lead', isHouseholdLead: true, household: { create: { name: `Joining HH ${TAG}` } } },
        });
        const m = await prisma.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: lead.householdId } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: AWAITING_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgConsentAt: new Date() } });

        const data = await (await get()).json();
        expect(data.households.find((x: { id: number }) => x.id === lead.householdId).awaitingPayment).toBe(true);
    });

    it('derives per-household validUntil from the live membership year and includes orgMembership.memberSince', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const res = await get();
        const data = await res.json();
        const h = data.households.find((x: { id: number }) => x.id === grantableHouseholdId);
        // Not settled for the live year ⇒ valid until the boundary that OPENED it (in
        // season: the upcoming boundary; after it: the one just passed, i.e. lapsed).
        // Nothing stored, nothing to update.
        const expected = coveredThrough(membershipYearCycle(new Date(Date.UTC(2000, 11, 25)), new Date()), false);
        expect(h.validUntil).toEqual(expect.stringMatching(new RegExp(`^${expected.toISOString().slice(0, 10)}`)));
        expect(h.orgMembership.memberSince).toBeTruthy();
    });
});

/**
 * settledForComingYear. The route's "settled this
 * cycle" probe consumes settledThisCycleWhere = kind-agnostic, status ACTIVE,
 * appliesToYear the live year (ARCHIVED never paid — sweep-only). Requires a boundary that puts
 * `now` inside the renewal window so the probe is live (out of season it matches
 * nothing, and settledForComingYear is trivially false — see the describe above).
 */
describe('GET /api/membership-ops/households — settledForComingYear', () => {
    const TAG4 = 'households-settled-fix4-test';
    let adminId: number;
    let restoreBoardSettings: () => Promise<void> = async () => {};

    // A boundary ~1 month ahead ⇒ windowStart ~1 month ago ⇒ now is in-season.
    const boundaryConfig = (() => {
        const b = new Date();
        b.setUTCMonth(b.getUTCMonth() + 1);
        return b;
    })();

    let initialActiveHouseholdId: number; // stray INITIAL activation in-window
    let archivedRenewalHouseholdId: number; // board-archived RENEWAL in-window
    let activeRenewalHouseholdId: number; // finished RENEWAL in-window (control)
    let bareGrantHouseholdId: number; // ACTIVE with no process at all (bare manual grant / import)

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { name: { contains: TAG4 } }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            const memberships = await prisma.orgMembership.findMany({ where: { householdId: { in: ids } }, select: { id: true } });
            await deleteProcessesWithDependents(fixtureClient, { where: { orgMembershipId: { in: memberships.map((m) => m.id) } } });
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
        await prisma.person.deleteMany({ where: { email: { contains: TAG4 } } });
    }

    beforeAll(async () => {
        restoreBoardSettings = await snapshotBoardSettings();
        await wipe();
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, orgMembershipYearBoundary: boundaryConfig, bgRecheckMonths: 12 },
            update: { orgMembershipYearBoundary: boundaryConfig, bgRecheckMonths: 12 },
        });

        adminId = (await fixtureClient.person.create({
            data: { email: `admin-${TAG4}@example.com`, name: 'Admin', isSysadmin: true, isHouseholdLead: true, household: { create: { name: `Admin HH ${TAG4}` } } },
        })).id;

        const now = new Date();

        // INITIAL activation stamped in-window: a family joining in-window buys the coming
        // year, so this is settled and validUntil moves a year forward.
        const a = await fixtureClient.person.create({
            data: { email: `initial-${TAG4}@example.com`, name: 'Initial Active', isHouseholdLead: true, household: { create: { name: `Initial HH ${TAG4}` } } },
        });
        initialActiveHouseholdId = a.householdId;
        const am = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: initialActiveHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: am.id, kind: 'INITIAL', membershipYear: liveMembershipYear(boundaryConfig, now), ...applicationTracks('INITIAL', 'ACTIVE'), stageEnteredAt: now, appliesToYear: liveMembershipYear(boundaryConfig, now) } });

        // Board-archived RENEWAL in-window: archive never completed payment, so this is
        // not settled and the money horizon stays put.
        const b = await fixtureClient.person.create({
            data: { email: `archived-${TAG4}@example.com`, name: 'Archived Renewal', isHouseholdLead: true, household: { create: { name: `Archived HH ${TAG4}` } } },
        });
        archivedRenewalHouseholdId = b.householdId;
        const bm = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: archivedRenewalHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: bm.id, kind: 'RENEWAL', membershipYear: testMembershipYear(boundaryConfig), ...applicationTracks('RENEWAL', 'ARCHIVED'), stageEnteredAt: now } });

        // Control: a finished RENEWAL (ACTIVE) in-window is settled.
        const c = await fixtureClient.person.create({
            data: { email: `renewalactive-${TAG4}@example.com`, name: 'Active Renewal', isHouseholdLead: true, household: { create: { name: `ActiveRenewal HH ${TAG4}` } } },
        });
        activeRenewalHouseholdId = c.householdId;
        const cm = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: activeRenewalHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: cm.id, kind: 'RENEWAL', membershipYear: liveMembershipYear(boundaryConfig, now), ...applicationTracks('RENEWAL', 'ACTIVE'), stageEnteredAt: now, appliesToYear: liveMembershipYear(boundaryConfig, now) } });

        // ACTIVE with no process at all: what a bare manual grant or an import records.
        // Coverage is what was bought, and nothing was — not settled, whatever its age.
        const d = await fixtureClient.person.create({
            data: { email: `bare-${TAG4}@example.com`, name: 'Bare Grant', isHouseholdLead: true, household: { create: { name: `Bare HH ${TAG4}` } } },
        });
        bareGrantHouseholdId = d.householdId;
        await fixtureClient.orgMembership.create({ data: { householdId: bareGrantHouseholdId, status: 'ACTIVE', memberSince: now } });
    });

    afterAll(async () => {
        await wipe();
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    async function fetchHouseholds() {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const res = await get();
        expect(res.status).toBe(200);
        const data = await res.json();
        // sanity: we are actually in renewal season, so both grant years are offered
        expect(data.grantYears).toEqual(grantableYears(boundaryConfig, new Date()));
        expect(data.grantYears).toHaveLength(2);
        return data.households as { id: number; settledForComingYear: boolean; validUntil: string | null }[];
    }

    it('an INITIAL activated in-window IS settled — a family joining in-window buys the coming year', async () => {
        const households = await fetchHouseholds();
        const h = households.find((x) => x.id === initialActiveHouseholdId);
        expect(h).toBeDefined();
        expect(h!.settledForComingYear).toBe(true);
        // Joining in-window buys the coming year: validUntil is one boundary further.
        const boundary = nextBoundary(boundaryConfig, new Date());
        const plusYear = new Date(Date.UTC(boundary.getUTCFullYear() + 1, boundary.getUTCMonth(), boundary.getUTCDate()));
        expect(h!.validUntil).toEqual(expect.stringMatching(new RegExp(`^${plusYear.toISOString().slice(0, 10)}`)));
    });

    it('a board-archived RENEWAL in-window is NOT settled — archive never completed payment', async () => {
        // ARCHIVED is the sweep's business only (handledThisCycleWhere: do not
        // reopen a process the board closed); the money horizon must not extend.
        const households = await fetchHouseholds();
        const h = households.find((x) => x.id === archivedRenewalHouseholdId);
        expect(h).toBeDefined();
        expect(h!.settledForComingYear).toBe(false);
        const expected = nextBoundary(boundaryConfig, new Date());
        expect(h!.validUntil).toEqual(expect.stringMatching(new RegExp(`^${expected.toISOString().slice(0, 10)}`)));
    });

    it('a finished RENEWAL (ACTIVE) in-window IS settled (control)', async () => {
        const households = await fetchHouseholds();
        const h = households.find((x) => x.id === activeRenewalHouseholdId);
        expect(h).toBeDefined();
        expect(h!.settledForComingYear).toBe(true);
    });

    it('an ACTIVE membership with no fee-paid process is NOT settled, however new (bare manual grant / import)', async () => {
        const households = await fetchHouseholds();
        const h = households.find((x) => x.id === bareGrantHouseholdId);
        expect(h).toBeDefined();
        expect(h!.settledForComingYear).toBe(false);
        const expected = nextBoundary(boundaryConfig, new Date());
        expect(h!.validUntil).toEqual(expect.stringMatching(new RegExp(`^${expected.toISOString().slice(0, 10)}`)));
    });

    it('the single-household detail branch (?id=) derives validUntil by the same rule', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
        const boundary = nextBoundary(boundaryConfig, new Date());
        const plusYear = new Date(Date.UTC(boundary.getUTCFullYear() + 1, boundary.getUTCMonth(), boundary.getUTCDate()));

        const settled = await (await get(`http://localhost:4000/api/membership-ops/households?id=${activeRenewalHouseholdId}`)).json();
        expect(settled.validUntil).toEqual(expect.stringMatching(new RegExp(`^${plusYear.toISOString().slice(0, 10)}`)));

        const unsettled = await (await get(`http://localhost:4000/api/membership-ops/households?id=${archivedRenewalHouseholdId}`)).json();
        expect(unsettled.validUntil).toEqual(expect.stringMatching(new RegExp(`^${boundary.toISOString().slice(0, 10)}`)));
    });
});
