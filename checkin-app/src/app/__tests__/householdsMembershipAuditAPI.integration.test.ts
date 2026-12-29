/**
 * @jest-environment node
 */
/**
 * Integration tests for audit logging on the board grant/revoke membership
 * actions in POST /api/membership-ops/households — granting (ACTIVE) and revoking
 * (REVOKED) must each write an AuditLog row recording who acted and what changed.
 *
 * Also covers a grant on a household's in-flight application at PENDING_PAYMENT: it
 * comps the PAYMENT gate and records the year posted — never archives, never bypasses BG. A bgClearedAt row settles to ACTIVE; a parallel-track row
 * (bgClearedAt null, BG still in review) settles to PENDING_BG_CLEARANCE and
 * stays INACTIVE until reviewers clear it.
 */

import { POST } from '@/app/api/membership-ops/households/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { grantableYears, liveMembershipYear } from '@/lib/membership/renewal';
import { membershipYearLabel, membershipYearOf } from '@/lib/programYear';
import { getServerSession } from 'next-auth/next';
import { config, ORG_DOMAIN } from '@/lib/config';
import { HOUSEHOLD_CHANGED, HOUSEHOLD_DENIED, openingYearChangedMessage, STAFF_HOUSEHOLD } from '@/lib/membership/grantRefusals';
import { lastRevokes, reactivationYears } from '@/lib/membership/reactivate';
import { GRANT_NEEDS_LEAD_EMAIL } from '@/lib/household/leads';
import { recordReversal } from '@/lib/finance/reconcile/exceptions';
import { testMembershipYear } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

const TAG = 'membership-audit-test';
// A real Treehouse-style interval so the BG-freshness rule has a configured value.
const BG_RECHECK_MONTHS = 31;
const BOUNDARY = new Date(Date.UTC(2000, 7, 1)); // Aug 1 (year rolls forward)
const FIXTURE_YEAR = testMembershipYear(BOUNDARY);
const YEAR = membershipYearOf(BOUNDARY, new Date());

// Runs `fn` with the live year's store product set to `variantId` (null: none), then puts the row back.
async function withLiveYearVariant(variantId: string | null, fn: () => Promise<void>) {
    const membershipYear = liveMembershipYear(BOUNDARY, new Date())!;
    const previous = await prisma.membershipYearVariant.findUnique({ where: { membershipYear } });
    await prisma.membershipYearVariant.deleteMany({ where: { membershipYear } });
    if (variantId) await prisma.membershipYearVariant.create({ data: { membershipYear, shopifyVariantId: variantId } });
    try {
        await fn();
    } finally {
        await prisma.membershipYearVariant.deleteMany({ where: { membershipYear } });
        if (previous) await prisma.membershipYearVariant.create({ data: previous });
    }
}

function post(body: unknown) {
    return POST(new Request('http://localhost:4000/api/membership-ops/households', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    }) as unknown as import('next/server').NextRequest);
}

/** Posts a grant carrying the household's status now, as the page sends the status it shows. */
async function grant(body: { householdId: number } & Record<string, unknown>) {
    const membership = await prisma.orgMembership.findUnique({ where: { householdId: body.householdId }, select: { status: true } });
    return post({ expectedStatus: membership?.status ?? 'NONE', ...body });
}

describe('POST /api/membership-ops/households — grant/revoke audit logging', () => {
    let boardId: number;
    let boardHouseholdId: number;
    let boardProcessId: number;
    let inactiveHouseholdId: number;
    let activeHouseholdId: number;
    let pendingRenewalHouseholdId: number;
    let pendingExternalHouseholdId: number;
    let midFlowHouseholdId: number;
    let midFlowProcessId: number;
    let bgNotFreshHouseholdId: number;
    let bgNotFreshProcessId: number;
    let grantableHouseholdId: number;
    let grantableProcessId: number;
    let grantableMembershipId: number;

    let restoreBoardSettings: () => Promise<void> = async () => {};

    // A household with one lead who has an email; no BG stamped unless the caller sets it.
    async function makeHousehold(label: string) {
        const person = await fixtureClient.person.create({
            data: { email: `${label}-${TAG}@example.com`, name: label, isHouseholdLead: true, household: { create: { name: `${label} ${TAG}` } } },
        });
        return person.householdId;
    }

    async function makeStaffHousehold(label: string) {
        const householdId = await makeHousehold(label);
        await fixtureClient.person.updateMany({ where: { householdId }, data: { email: `${label}-${TAG}@${ORG_DOMAIN}` } });
        return householdId;
    }

    async function setLead(householdId: number, lastBackgroundCheck: Date | null) {
        await fixtureClient.person.updateMany({ where: { householdId }, data: { isHouseholdLead: true, lastBackgroundCheck } });
    }

    beforeAll(async () => {
        const leaked = await prisma.person.findMany({
            where: { email: { contains: TAG } }, select: { id: true },
        });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: leaked.map(u => u.id) } } });
        await prisma.person.deleteMany({ where: { email: { contains: TAG } } });

        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, standardMembershipFeeCents: 0, volunteerMembershipFeeCents: 0, orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: BG_RECHECK_MONTHS },
            update: { orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: BG_RECHECK_MONTHS },
        });

        // Acting board member (in their own household). Also given a grantable
        // renewal so the own-household COI test exercises the real 403, not a
        // 409-no-renewal masking it.
        const board = await fixtureClient.person.create({
            data: { email: `board-${TAG}@example.com`, name: 'Board Actor', isBoardMember: true, isHouseholdLead: true, lastBackgroundCheck: new Date(), household: { create: { name: "Test HH" } } },
        });
        boardId = board.id;
        boardHouseholdId = board.householdId;
        const boardMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: boardHouseholdId, status: 'NONE' } });
        boardProcessId = (await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: boardMembership.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() },
        })).id;

        // A household with no membership row → will be granted (ACTIVE).
        const inactive = await fixtureClient.person.create({
            data: { email: `inactive-${TAG}@example.com`, name: 'Inactive Member', isHouseholdLead: true, household: { create: { name: "Test HH" } } },
        });
        inactiveHouseholdId = inactive.householdId;

        // A household that is already ACTIVE → will be revoked (REVOKED).
        const active = await fixtureClient.person.create({
            data: { email: `active-${TAG}@example.com`, name: 'Active Member', isHouseholdLead: true, household: { create: { name: "Test HH" } } },
        });
        activeHouseholdId = active.householdId;
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: activeHouseholdId, status: 'ACTIVE' } });

        // RENEWAL opened by the sweep, member hasn't engaged yet → 409.
        pendingRenewalHouseholdId = await makeHousehold('pendingrenewal');
        const prMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: pendingRenewalHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: prMembership.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_RENEWAL') } });

        // RENEWAL awaiting the external step (sign + maybe BG consent) → 409.
        pendingExternalHouseholdId = await makeHousehold('pendingexternal');
        const peMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: pendingExternalHouseholdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: peMembership.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_EXTERNAL_ACTION') } });

        // Parallel-track: PENDING_PAYMENT with bgClearedAt null, BG consent recorded
        // (review runs in parallel). Grant comps payment → PENDING_BG_CLEARANCE (200).
        midFlowHouseholdId = await makeHousehold('midflow');
        const midMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: midFlowHouseholdId, status: 'ACTIVE' } });
        midFlowProcessId = (await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: midMembership.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgConsentAt: new Date() },
        })).id;
        await setLead(midFlowHouseholdId, new Date());

        // PENDING_PAYMENT with bgClearedAt set, no lead has a fresh check. Grant comps
        // payment; BG is already cleared on the process → settles to ACTIVE (200).
        bgNotFreshHouseholdId = await makeHousehold('bgnotfresh');
        const bnfMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: bgNotFreshHouseholdId, status: 'ACTIVE' } });
        bgNotFreshProcessId = (await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: bnfMembership.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() },
        })).id;
        await setLead(bgNotFreshHouseholdId, null);

        // PENDING_PAYMENT + bgClearedAt + fresh lead BG → grantable (success case).
        grantableHouseholdId = await makeHousehold('grantable');
        const grMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: grantableHouseholdId, status: 'ACTIVE' } });
        grantableMembershipId = grMembership.id;
        grantableProcessId = (await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: grMembership.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() },
        })).id;
        await setLead(grantableHouseholdId, new Date());
    });

    afterAll(async () => {
        const ids = await prisma.person.findMany({
            where: { email: { contains: TAG } }, select: { id: true, householdId: true },
        });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: ids.map(u => u.id) } } });
        await prisma.paymentException.deleteMany({ where: { personId: { in: ids.map(u => u.id) } } });
        const memberships = await prisma.orgMembership.findMany({
            where: { householdId: { in: ids.map(u => u.householdId) } }, select: { id: true },
        });
        // Processes FK onto membership with onDelete Restrict — clear them first.
        await deleteProcessesWithDependents(fixtureClient, { where: { orgMembershipId: { in: memberships.map(m => m.id) } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids.map(u => u.householdId) } });
        await prisma.person.deleteMany({ where: { email: { contains: TAG } } });
        await prisma.household.deleteMany({ where: { id: { in: ids.map(u => u.householdId) } } });
        await restoreBoardSettings();
    });

    it('grant needs a reason', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const res = await grant({ householdId: inactiveHouseholdId, year: YEAR });
        expect(res.status).toBe(400);
    });

    it('grant with no application opens an INITIAL one and leaves the household NONE (money only)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await grant({ householdId: inactiveHouseholdId, year: FIXTURE_YEAR, reason: 'Paid by check' });
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.paid).toBe(false);
        expect(data.opened).toBe(true);

        const membership = await prisma.orgMembership.findUnique({ where: { householdId: inactiveHouseholdId } });
        expect(membership?.status).toBe('NONE');
        const process = await prisma.orgMembershipProcess.findFirst({ where: { orgMembershipId: membership!.id } });
        expect(process).toMatchObject({ kind: 'INITIAL', status: 'INTAKE', paidAt: null });

        // Granting again before the family reaches payment refuses and opens nothing new.
        const again = await grant({ householdId: inactiveHouseholdId, year: FIXTURE_YEAR, reason: 'Paid by check' });
        expect(again.status).toBe(409);
        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: membership!.id } })).toBe(1);
    });

    it('grant pays an in-flight application at PENDING_PAYMENT: check pending → PENDING_BG_CLEARANCE, household stays NONE', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('grantpending');
        const m = await prisma.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId } });
        const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgConsentAt: new Date() } });

        const res = await grant({ householdId, year: YEAR, reason: 'Paid by check' });
        expect(res.status).toBe(200);
        expect((await res.json()).paid).toBe(true);

        const after = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: p.id } });
        expect(after.status).toBe('PENDING_BG_CLEARANCE');
        expect(after.paidAt).not.toBeNull();
        expect(after.certificationNote).toBe('Paid by check');
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('NONE');
    });

    it('grant on a REVOKED household with a cleared check converges it to ACTIVE', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('grantrevoked');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'REVOKED' } });
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() } });

        const res = await grant({ householdId, year: YEAR, reason: 'Paid by check' });
        expect(res.status).toBe(200);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('ACTIVE');
    });

    it('grant on a DENIED household changes nothing and raises no board exception', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('grantdenied');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });

        const res = await grant({ householdId, year: YEAR, reason: 'Paid by check' });
        expect(res.status).toBe(409);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DENIED');
        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: m.id } })).toBe(0);
        const person = await prisma.person.findFirstOrThrow({ where: { householdId } });
        expect(await prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', personId: person.id } })).toBe(0);
    });

    it('grant on a DENIED household with a payable renewal changes nothing and raises no board exception', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('comingyeardenied');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });
        const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'RENEWAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgClearedAt: new Date() } });

        const res = await grant({ householdId, year: YEAR, reason: 'Paid by check' });
        expect(res.status).toBe(409);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DENIED');
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null });
        const person = await prisma.person.findFirstOrThrow({ where: { householdId } });
        expect(await prisma.paymentException.count({
            where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', OR: [{ personId: person.id }, { processId: p.id }] },
        })).toBe(0);
    });

    it('grant on a lapsed ACTIVE household with nothing in flight opens its renewal, in or out of season', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('lapsedactive');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'ACTIVE' } });

        await withLiveYearVariant('990000000003887', async () => {
            const res = await grant({ householdId, year: FIXTURE_YEAR, reason: 'Paid by check' });
            expect(res.status).toBe(200);
            expect(await res.json()).toMatchObject({ paid: false, opened: true });
            expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('ACTIVE');
            const processes = await prisma.orgMembershipProcess.findMany({ where: { orgMembershipId: m.id } });
            expect(processes).toHaveLength(1);
            expect(processes[0]).toMatchObject({ kind: 'RENEWAL', status: 'PENDING_RENEWAL', paidAt: null });

            // Granting again before the family reaches payment refuses and opens nothing new.
            const again = await grant({ householdId, year: FIXTURE_YEAR, reason: 'Paid by check' });
            expect(again.status).toBe(409);
            expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: m.id } })).toBe(1);
        });
    });

    it('grant on a lapsed ACTIVE household refuses to open a renewal while the live year has no store product', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('noproduct');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'ACTIVE' } });

        // The dev mock variant would stand in for a missing product; this case needs none.
        const mockActive = jest.spyOn(config, 'shopifyMockActive').mockReturnValue(false);
        await withLiveYearVariant(null, async () => {
            const res = await grant({ householdId, year: FIXTURE_YEAR, reason: 'Paid by check' });
            expect(res.status).toBe(409);
            expect((await res.json()).error).toMatch(/^No membership product is set for \d{4}-\d{4}, so the family couldn't pay\./);
            expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: m.id } })).toBe(0);
        }).finally(() => mockActive.mockRestore());
    });

    it('grant on an ACTIVE household already paid for the live year refuses and opens nothing', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('paidactive');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'ACTIVE' } });
        await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: m.id, kind: 'RENEWAL', membershipYear: liveMembershipYear(BOUNDARY, new Date()), ...applicationTracks('RENEWAL', 'ACTIVE'), paidAt: new Date(), bgClearedAt: new Date(), stageEnteredAt: new Date(), appliesToYear: liveMembershipYear(BOUNDARY, new Date()) },
        });

        const res = await grant({ householdId, year: FIXTURE_YEAR, reason: 'Paid by check' });
        expect(res.status).toBe(409);
        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: m.id } })).toBe(1);
    });

    it("refuses revoke, deny and restore on the actor's OWN household", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        for (const body of [{ active: false }, { deny: true }, { deny: false }].map((b) => ({ ...b, reason: 'test' }))) {
            const res = await post({ householdId: boardHouseholdId, ...body });
            expect(res.status).toBe(403);
        }
    });

    it("refuses to grant the actor's OWN household (conflict of interest), sysadmin included", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const res = await grant({ householdId: boardHouseholdId, year: YEAR });
        expect(res.status).toBe(403);
        const before = await prisma.orgMembership.findUnique({ where: { householdId: boardHouseholdId } });
        expect(before?.status ?? 'NONE').not.toBe('ACTIVE'); // not granted

        // Holding sysadmin — alone or alongside board — buys no way through.
        for (const roles of [{ isSysadmin: true }, { isBoardMember: true, isSysadmin: true }]) {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, ...roles } });
            const denied = await grant({ householdId: boardHouseholdId, year: YEAR });
            expect(denied.status).toBe(403);
            const after = await prisma.orgMembership.findUnique({ where: { householdId: boardHouseholdId } });
            expect(after?.status ?? 'NONE').not.toBe('ACTIVE');
        }
    });

    it('grant: renewal at PENDING_RENEWAL (not started) → 409, unchanged', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await grant({ householdId: pendingRenewalHouseholdId, year: YEAR, reason: 'Renewal grant test' });
        expect(res.status).toBe(409);

        const membership = await prisma.orgMembership.findUnique({ where: { householdId: pendingRenewalHouseholdId } });
        const process = await prisma.orgMembershipProcess.findFirst({ where: { orgMembershipId: membership!.id } });
        expect(process?.status).toBe('PENDING_RENEWAL');
    });

    it('grant: renewal at PENDING_EXTERNAL_ACTION → 409, unchanged', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await grant({ householdId: pendingExternalHouseholdId, year: YEAR, reason: 'Renewal grant test' });
        expect(res.status).toBe(409);

        const membership = await prisma.orgMembership.findUnique({ where: { householdId: pendingExternalHouseholdId } });
        const process = await prisma.orgMembershipProcess.findFirst({ where: { orgMembershipId: membership!.id } });
        expect(process?.status).toBe('PENDING_EXTERNAL_ACTION');
    });

    it('grant: parallel-track (PENDING_PAYMENT, bgClearedAt null) → 200, settles to PENDING_BG_CLEARANCE (payment comped, BG still gating)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await grant({ householdId: midFlowHouseholdId, year: YEAR, reason: 'Renewal grant test' });
        expect(res.status).toBe(200);

        // BG gate NOT bypassed: process parks at PENDING_BG_CLEARANCE (paid, awaiting
        // the check), NOT ACTIVE — reviewers must still clear it.
        const process = await prisma.orgMembershipProcess.findUnique({ where: { id: midFlowProcessId } });
        expect(process?.status).toBe('PENDING_BG_CLEARANCE');
        expect(process?.paidAt).not.toBeNull();
    });

    it("grant: bgClearedAt set but no household lead has a fresh check → 200, settles to ACTIVE (BG already cleared on the process)", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await grant({ householdId: bgNotFreshHouseholdId, year: YEAR, reason: 'Renewal grant test' });
        expect(res.status).toBe(200);

        const process = await prisma.orgMembershipProcess.findUnique({ where: { id: bgNotFreshProcessId } });
        expect(process?.status).toBe('ACTIVE');
        expect(process?.paidAt).not.toBeNull();
    });

    it("refuses grant for the actor's OWN household (conflict of interest), sysadmin included", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const res = await grant({ householdId: boardHouseholdId, year: YEAR, reason: 'Renewal grant test' });
        expect(res.status).toBe(403);
        const stillPending = await prisma.orgMembershipProcess.findUnique({ where: { id: boardProcessId } });
        expect(stillPending?.status).toBe('PENDING_PAYMENT');

        // Sysadmin gets no separate door through certifyPaymentPlan either.
        for (const roles of [{ isSysadmin: true }, { isBoardMember: true, isSysadmin: true }]) {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, ...roles } });
            const denied = await grant({ householdId: boardHouseholdId, year: YEAR, reason: 'Renewal grant test' });
            expect(denied.status).toBe(403);
            const unsettled = await prisma.orgMembershipProcess.findUnique({ where: { id: boardProcessId } });
            expect(unsettled?.status).toBe('PENDING_PAYMENT');
        }
    });

    it('grant: missing reason → 400, no mutation', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await grant({ householdId: grantableHouseholdId, year: YEAR });
        expect(res.status).toBe(400);

        const process = await prisma.orgMembershipProcess.findUnique({ where: { id: grantableProcessId } });
        expect(process?.status).toBe('PENDING_PAYMENT');
        expect(process?.paidAt).toBeNull();

        // Whitespace-only reason is treated the same as missing.
        const res2 = await grant({ householdId: grantableHouseholdId, year: YEAR, reason: '   ' });
        expect(res2.status).toBe(400);
    });

    it('grant: PENDING_PAYMENT + bgClearedAt + fresh lead BG → 200, completes payment (no archive, no 2nd process)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await grant({ householdId: grantableHouseholdId, year: YEAR, reason: 'Family paid the membership fee in person at the board meeting.' });
        expect(res.status).toBe(200);

        const membership = await prisma.orgMembership.findUnique({ where: { householdId: grantableHouseholdId } });
        expect(membership?.status).toBe('ACTIVE');

        // The SAME process settles — no archive, no second process created.
        const process = await prisma.orgMembershipProcess.findUnique({ where: { id: grantableProcessId } });
        expect(process?.status).toBe('ACTIVE');
        expect(process?.paidAt).not.toBeNull();
        expect(process?.manualPaymentById).toBe(boardId);
        expect(process?.certificationNote).toBe('Family paid the membership fee in person at the board meeting.');
        expect(process?.appliesToYear).toBe(YEAR);
        const processCount = await prisma.orgMembershipProcess.count({ where: { orgMembershipId: grantableMembershipId } });
        expect(processCount).toBe(1);

        // The activate() transition audit carries the reason and the granted year.
        const audits = await prisma.auditLog.findMany({
            where: { actorId: boardId, tableName: 'OrgMembershipProcess', affectedEntityId: grantableProcessId },
            orderBy: { id: 'asc' },
        });
        const activateAudit = audits.find(a => (a.newData as { status?: string })?.status === 'ACTIVE');
        expect(activateAudit).toBeTruthy();
        expect((activateAudit!.newData as { via: string }).via).toBe('manual');
        expect((activateAudit!.newData as { certificationNote?: string }).certificationNote).toBe('Family paid the membership fee in person at the board meeting.');
        expect(activateAudit).toMatchObject({ secondaryAffectedEntity: grantableHouseholdId, newData: expect.objectContaining({ grantedYear: YEAR, reason: 'Family paid the membership fee in person at the board meeting.' }) });
    });

    it.each([[YEAR - 1], [YEAR + 2], [String(YEAR)], [null]])('refuses year %s, which no button offers (400, nothing paid)', async (year) => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold(`badyear${typeof year}${String(year)}`);
        const m = await prisma.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId } });
        const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgConsentAt: new Date() } });

        const res = await grant({ householdId, year, reason: 'Paid by check' });
        expect(res.status).toBe(400);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null });
    });

    it('refuses a grant that does not say which status the Board saw (400, nothing paid)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('noexpectedstatus');
        const m = await prisma.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId } });
        const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgConsentAt: new Date() } });

        const res = await post({ householdId, year: YEAR, reason: 'Paid by check' });
        expect(res.status).toBe(400);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null });
    });

    it('a grant on a household revoked after the Board saw it ACTIVE opens nothing (409)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('revokedwhiledeciding');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'REVOKED' } });

        const res = await post({ householdId, year: YEAR, expectedStatus: 'ACTIVE', reason: 'Paid by check' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(HOUSEHOLD_CHANGED);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('REVOKED');
        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: m.id } })).toBe(0);
    });

    it('a grant carrying active: true beside its year records that year', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('activeandyear');
        const m = await prisma.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId } });
        const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'INITIAL', membershipYear: FIXTURE_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), bgConsentAt: new Date() } });

        expect((await grant({ householdId, active: true, year: YEAR, reason: 'Paid by check' })).status).toBe(200);
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: p.id } })).appliesToYear).toBe(YEAR);
    });

    it.each([[{ active: true }], [{ comingYear: true }], [{}]])('a body with no year and no explicit revoke (%j) changes nothing', async (body) => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold(`noyear${Object.keys(body).join('')}`);
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'ACTIVE' } });

        const res = await post({ householdId, ...body, reason: 'Paid by check' });
        expect(res.status).toBe(400);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('ACTIVE');
    });

    it.each(['NONE', 'REVOKED'] as const)('outside the renewal window, a %s household gets an application for the year in progress', async (status) => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        // A boundary six months behind puts `now` outside the two-month window.
        const outOfSeason = new Date();
        outOfSeason.setUTCDate(1);
        outOfSeason.setUTCMonth(outOfSeason.getUTCMonth() - 6);
        const years = grantableYears(outOfSeason, new Date()).map((y) => y.year);
        expect(years).toHaveLength(1);
        const householdId = await makeHousehold(`outopen${status.toLowerCase()}`);
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status } });
        await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: outOfSeason } });
        try {
            expect((await grant({ householdId, year: years[0], reason: 'New family' })).status).toBe(200);
            const opened = await prisma.orgMembershipProcess.findMany({ where: { orgMembershipId: m.id } });
            expect(opened).toMatchObject([{ kind: 'INITIAL', status: 'INTAKE', membershipYear: years[0] }]);
        } finally {
            await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: BOUNDARY } });
        }
    });

    describe('inside the renewal window', () => {
        // A boundary about a month ahead puts `now` inside the two-month window.
        const inSeason = (() => {
            const b = new Date();
            b.setUTCMonth(b.getUTCMonth() + 1);
            return b;
        })();
        const [inProgress, coming] = grantableYears(inSeason, new Date()).map((y) => y.year);

        beforeAll(async () => {
            await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: inSeason } });
        });
        afterAll(async () => {
            await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: BOUNDARY } });
        });

        async function application(label: string, kind: 'INITIAL' | 'RENEWAL', membershipYear: number) {
            const householdId = await makeHousehold(label);
            const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: kind === 'RENEWAL' ? 'ACTIVE' : 'NONE' } });
            const p = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind, ...applicationTracks(kind, 'PENDING_PAYMENT'), membershipYear, contractSignedAt: new Date(), bgConsentAt: new Date() } });
            return { householdId, processId: p.id };
        }

        it('a renewal granted for the year in progress records that year', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
            const { householdId, processId } = await application('seasonrenewal', 'RENEWAL', inProgress);

            expect((await grant({ householdId, year: inProgress, reason: 'Paid by check' })).status).toBe(200);
            expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).appliesToYear).toBe(inProgress);
        });

        it('a joining application granted for the coming year records that year', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
            const { householdId, processId } = await application('seasonjoin', 'INITIAL', coming);

            expect((await grant({ householdId, year: coming, reason: 'Paid by check' })).status).toBe(200);
            expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).appliesToYear).toBe(coming);
        });

        it.each([null, 'NONE', 'REVOKED'] as const)('a household with status %s gets an application for the coming year, and none when asked for the year in progress', async (status) => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
            const householdId = await makeHousehold(`seasonopen${String(status).toLowerCase()}`);
            if (status) await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status } });
            const opened = () => prisma.orgMembershipProcess.findMany({ where: { orgMembership: { householdId } } });

            const stale = await grant({ householdId, year: inProgress, reason: 'New family' });
            expect(stale.status).toBe(409);
            expect((await stale.json()).error).toBe(openingYearChangedMessage(membershipYearLabel(coming)));
            expect(await opened()).toEqual([]);

            expect((await grant({ householdId, year: coming, reason: 'New family' })).status).toBe(200);
            expect(await opened()).toMatchObject([{ kind: 'INITIAL', status: 'INTAKE', membershipYear: coming }]);
        });

        it('two grants at once: the first records its year, the second is told it is already paid', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
            const { householdId, processId } = await application('seasonrace', 'INITIAL', coming);

            const results = await Promise.all([inProgress, coming].map((year) => grant({ householdId, year, reason: 'Paid by check', acknowledgeYearMismatch: true })));
            const [winner] = results.filter((r) => r.status === 200);
            const [loser] = results.filter((r) => r.status === 409);
            expect(winner).toBeDefined();
            expect((await loser.json()).error).toMatch(/already paid/);

            const process = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
            expect(process.status).toBe('PENDING_BG_CLEARANCE');
            const grants = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembershipProcess', affectedEntityId: processId, actorId: boardId } });
            const granted = grants.map((a) => (a.newData as { grantedYear?: number })?.grantedYear).filter(Boolean);
            expect(granted).toEqual([process.appliesToYear]);
        });
    });

    describe('reactivating a revoked household that already completed the year', () => {
        const REASON = 'revoked by mistake';
        const reactivate = (householdId: number, year = YEAR) => post({ householdId, year, reactivate: true, expectedStatus: 'REVOKED', reason: REASON });
        const statusOf = async (householdId: number) => (await prisma.orgMembership.findUniqueOrThrow({ where: { householdId } })).status;
        const applications = (orgMembershipId: number) => prisma.orgMembershipProcess.findMany({ where: { orgMembershipId }, orderBy: { id: 'asc' } });
        const offered = async (m: { id: number; householdId: number }, years = [YEAR]) => (await reactivationYears([m], years)).get(m.id);

        /** A REVOKED household whose application for `paidYear` became a membership, with its lead's check dated `check`. */
        async function revoked(label: string, { paidYear = YEAR, check = new Date(), shopifyOrderId = null }: { paidYear?: number; check?: Date | null; shopifyOrderId?: string | null } = {}) {
            const householdId = await makeHousehold(label);
            await setLead(householdId, check);
            const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId, status: 'REVOKED' } });
            await fixtureClient.orgMembershipProcess.create({
                data: {
                    orgMembershipId: m.id, kind: 'INITIAL', membershipYear: paidYear, ...applicationTracks('INITIAL', 'ACTIVE'),
                    contractSignedAt: new Date(), bgClearedAt: new Date(), paidAt: new Date(), appliesToYear: paidYear, shopifyOrderId,
                },
            });
            return m;
        }

        beforeEach(() => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        });

        it('paid and cleared: ACTIVE at once, with no new application, audited with the reason and the year', async () => {
            const m = await revoked('reactivate');
            const before = await applications(m.id);
            expect(await offered(m)).toBe(YEAR);

            const res = await reactivate(m.householdId);
            expect(res.status).toBe(200);
            expect((await res.json()).message).toMatch(/^Reactivated/);
            expect(await statusOf(m.householdId)).toBe('ACTIVE');
            expect(await applications(m.id)).toEqual(before);
            const audits = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembership', affectedEntityId: m.id } });
            expect(audits).toHaveLength(1);
            expect(audits[0]).toMatchObject({
                actorId: boardId,
                secondaryAffectedEntity: m.householdId,
                oldData: { status: 'REVOKED' },
                newData: { status: 'ACTIVE', reason: REASON, reactivatedYear: YEAR },
            });
        });

        it('reads who revoked the household and why, the latest revoke winning', async () => {
            const m = await revoked('reactivatelastrevoke');
            expect((await lastRevokes([m.id])).has(m.id)).toBe(false);
            for (const reason of ['first', 'second']) {
                await fixtureClient.orgMembership.update({ where: { id: m.id }, data: { status: 'ACTIVE' } });
                expect((await post({ householdId: m.householdId, active: false, reason })).status).toBe(200);
            }
            expect((await lastRevokes([m.id])).get(m.id)).toEqual({ at: expect.any(Date), by: 'Board Actor', reason: 'second' });
        });

        it('refuses a household whose leads have no email', async () => {
            const m = await revoked('reactivatenoemail');
            const lead = await prisma.person.findFirstOrThrow({ where: { householdId: m.householdId } });
            await fixtureClient.person.update({ where: { id: lead.id }, data: { email: null } });
            try {
                const res = await reactivate(m.householdId);
                expect(res.status).toBe(409);
                expect((await res.json()).error).toBe(GRANT_NEEDS_LEAD_EMAIL);
                expect(await statusOf(m.householdId)).toBe('REVOKED');
            } finally {
                await fixtureClient.person.update({ where: { id: lead.id }, data: { email: lead.email } });
            }
        });

        it("refuses a staff account's household", async () => {
            const m = await revoked('reactivatestaff');
            await fixtureClient.person.updateMany({ where: { householdId: m.householdId }, data: { email: `reactivatestaff-${TAG}@${ORG_DOMAIN}` } });
            const before = await applications(m.id);

            const res = await reactivate(m.householdId);
            expect(res.status).toBe(409);
            expect((await res.json()).error).toBe(STAFF_HOUSEHOLD);
            expect(await statusOf(m.householdId)).toBe('REVOKED');
            expect(await applications(m.id)).toEqual(before);
        });

        it('needs a reason', async () => {
            const m = await revoked('reactivatenoreason');
            expect((await post({ householdId: m.householdId, year: YEAR, reactivate: true, expectedStatus: 'REVOKED', reason: ' ' })).status).toBe(400);
            expect(await statusOf(m.householdId)).toBe('REVOKED');
        });

        it('paid with a lapsed check: not offered and refused; the grant opens an application as before', async () => {
            const m = await revoked('reactivatelapsed', { check: new Date('2015-01-01') });
            expect(await offered(m)).toBeUndefined();
            expect((await reactivate(m.householdId)).status).toBe(409);
            expect(await statusOf(m.householdId)).toBe('REVOKED');

            const res = await grant({ householdId: m.householdId, year: FIXTURE_YEAR, reason: REASON });
            expect(await res.json()).toMatchObject({ paid: false, opened: true });
            expect(await statusOf(m.householdId)).toBe('REVOKED');
        });

        it('paid with a disputed check: not offered and refused', async () => {
            const m = await revoked('reactivatedisputed');
            const lead = await prisma.person.findFirstOrThrow({ where: { householdId: m.householdId } });
            const review = await fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', subjectPersonId: lead.id, ...applicationTracks('PERSON_BG', 'BLOCKED'), bgConsentAt: new Date() } });
            try {
                expect(await offered(m)).toBeUndefined();
                expect((await reactivate(m.householdId)).status).toBe(409);
                expect(await statusOf(m.householdId)).toBe('REVOKED');
            } finally {
                await deleteProcessesWithDependents(fixtureClient, { where: { id: review.id } });
            }
        });

        it('not paid for this year: not offered and refused; the grant opens an application', async () => {
            const m = await revoked('reactivateunpaid', { paidYear: YEAR - 1 });
            expect(await offered(m)).toBeUndefined();
            expect((await reactivate(m.householdId)).status).toBe(409);
            expect(await applications(m.id)).toHaveLength(1);

            const res = await grant({ householdId: m.householdId, year: FIXTURE_YEAR, reason: REASON });
            expect(await res.json()).toMatchObject({ paid: false, opened: true });
            expect(await statusOf(m.householdId)).toBe('REVOKED');
        });

        it('a refunded payment does not count as paid', async () => {
            const shopifyOrderId = `refunded-${TAG}`;
            const m = await revoked('reactivaterefunded', { shopifyOrderId });
            expect(await offered(m)).toBe(YEAR);
            await recordReversal(shopifyOrderId, 'REFUND');
            try {
                expect(await offered(m)).toBeUndefined();
                expect((await reactivate(m.householdId)).status).toBe(409);
                expect(await statusOf(m.householdId)).toBe('REVOKED');
            } finally {
                await prisma.orderReversal.deleteMany({ where: { shopifyOrderId } });
            }
        });

        it('denied while the Board decides: refused, still DENIED', async () => {
            const m = await revoked('reactivatedenied');
            await fixtureClient.orgMembership.update({ where: { id: m.id }, data: { status: 'DENIED' } });
            const res = await reactivate(m.householdId);
            expect(res.status).toBe(409);
            expect((await res.json()).error).toBe(HOUSEHOLD_DENIED);
            expect(await statusOf(m.householdId)).toBe('DENIED');
        });

        it('moved to NONE while the Board decides: refused, unchanged', async () => {
            const m = await revoked('reactivatechanged');
            await fixtureClient.orgMembership.update({ where: { id: m.id }, data: { status: 'NONE' } });
            const res = await reactivate(m.householdId);
            expect(res.status).toBe(409);
            expect((await res.json()).error).toBe(HOUSEHOLD_CHANGED);
            expect(await statusOf(m.householdId)).toBe('NONE');
        });

        it('two Board members at once: one reactivates, the other is told it changed', async () => {
            const m = await revoked('reactivaterace');
            const results = await Promise.all([reactivate(m.householdId), reactivate(m.householdId)]);
            expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
            expect((await results.find((r) => r.status === 409)!.json()).error).toBe(HOUSEHOLD_CHANGED);
            expect(await statusOf(m.householdId)).toBe('ACTIVE');
            expect(await prisma.auditLog.count({ where: { tableName: 'OrgMembership', affectedEntityId: m.id } })).toBe(1);
        });

        it('refuses a sysadmin who is not on the Board', async () => {
            const m = await revoked('reactivatesysadmin');
            const sysadmin = await fixtureClient.person.create({
                data: { email: `sysadmin-${TAG}@example.com`, name: 'Sysadmin', isSysadmin: true, isHouseholdLead: true, household: { create: { name: `sysadmin ${TAG}` } } },
            });
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: sysadmin.id, isSysadmin: true } });
            expect((await reactivate(m.householdId)).status).toBe(403);
            expect(await statusOf(m.householdId)).toBe('REVOKED');
        });

        it.each(['PENDING_RENEWAL', 'PENDING_EXTERNAL_ACTION', 'PENDING_PAYMENT', 'PENDING_BG_CLEARANCE'] as const)(
            "another year's renewal at %s: offered, reactivated, and the renewal is untouched", async (step) => {
                const m = await revoked(`reactivateother${step.toLowerCase().replaceAll('_', '')}`);
                await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'RENEWAL', membershipYear: YEAR + 1, ...applicationTracks('RENEWAL', step) } });
                const before = await applications(m.id);
                expect(await offered(m)).toBe(YEAR);

                expect((await reactivate(m.householdId)).status).toBe(200);
                expect(await statusOf(m.householdId)).toBe('ACTIVE');
                expect(await applications(m.id)).toEqual(before);
            });

        it.each([
            ["this year's renewal, not started", 'RENEWAL', YEAR, 'PENDING_RENEWAL', 'is at PENDING_RENEWAL'],
            ["this year's renewal, awaiting payment", 'RENEWAL', YEAR, 'PENDING_PAYMENT', HOUSEHOLD_CHANGED],
            ["another year's joining application, before payment", 'INITIAL', YEAR + 1, 'INTAKE', 'is at INTAKE'],
        ] as const)('not offered and refused with %s', async (_what, kind, membershipYear, step, message) => {
            const m = await revoked(`reactivatestopped${kind}${step}`.toLowerCase());
            await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind, membershipYear, ...applicationTracks(kind, step) } });
            expect(await offered(m)).toBeUndefined();
            const res = await reactivate(m.householdId);
            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain(message);
            expect(await statusOf(m.householdId)).toBe('REVOKED');
        });

        it("refuses while another year's renewal is blocked", async () => {
            const m = await revoked('reactivateblocked');
            await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'RENEWAL', membershipYear: YEAR + 1, ...applicationTracks('RENEWAL', 'BLOCKED') } });
            const res = await reactivate(m.householdId);
            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain('blocked application');
            expect(await statusOf(m.householdId)).toBe('REVOKED');
        });

        describe('inside the renewal window', () => {
            // A boundary about a month ahead puts `now` inside the two-month window.
            const boundary = new Date();
            boundary.setUTCMonth(boundary.getUTCMonth() + 1);
            const [inProgress, coming] = grantableYears(boundary, new Date()).map((y) => y.year);

            beforeAll(async () => {
                await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: boundary } });
            });
            afterAll(async () => {
                await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: BOUNDARY } });
            });

            it('reactivates the year in progress and leaves the coming year unpaid, then its own grant pays that', async () => {
                const m = await revoked('reactivateseason', { paidYear: inProgress });
                const renewal = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: m.id, kind: 'RENEWAL', membershipYear: coming, ...applicationTracks('RENEWAL', 'PENDING_PAYMENT') } });
                expect(await offered(m, [inProgress, coming])).toBe(inProgress);
                expect((await reactivate(m.householdId, coming)).status).toBe(409);

                expect((await reactivate(m.householdId, inProgress)).status).toBe(200);
                expect(await statusOf(m.householdId)).toBe('ACTIVE');
                expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: renewal.id } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null, appliesToYear: null });

                expect((await grant({ householdId: m.householdId, year: coming, reason: 'Paid by check' })).status).toBe(200);
                const granted = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: renewal.id } });
                expect(granted.appliesToYear).toBe(coming);
                expect(granted.paidAt).not.toBeNull();
            });

            it('offers the coming year to a household that completed only that one', async () => {
                const m = await revoked('reactivatecoming', { paidYear: coming });
                expect(await offered(m, [inProgress, coming])).toBe(coming);
                expect((await reactivate(m.householdId, coming)).status).toBe(200);
                expect(await statusOf(m.householdId)).toBe('ACTIVE');
            });
        });
    });

    it('revokes an active household, sets REVOKED, and writes an audit row', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const res = await post({ householdId: activeHouseholdId, active: false, reason: 'payment lapsed' });
        expect(res.status).toBe(200);

        const membership = await prisma.orgMembership.findUnique({ where: { householdId: activeHouseholdId } });
        expect(membership?.status).toBe('REVOKED');

        const audit = await prisma.auditLog.findFirst({
            where: { actorId: boardId, tableName: 'OrgMembership', affectedEntityId: membership!.id },
            orderBy: { id: 'desc' },
        });
        expect(audit).not.toBeNull();
        expect(audit!.actorId).toBe(boardId);
        expect((audit!.oldData as { status: string }).status).toBe('ACTIVE');
        expect(audit!.newData).toMatchObject({ status: 'REVOKED', reason: 'payment lapsed' });
    });

    it("refuses a staff account's household a grant, and still revokes or denies its membership", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });

        const unjoined = await makeStaffHousehold('staffnone');
        const refused = await grant({ householdId: unjoined, year: YEAR, reason: 'Paid by check' });
        expect(refused.status).toBe(409);
        expect((await refused.json()).error).toBe(STAFF_HOUSEHOLD);
        expect(await prisma.orgMembership.count({ where: { householdId: unjoined } })).toBe(0);

        const active = await makeStaffHousehold('staffactive');
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId: active, status: 'ACTIVE' } });
        const statusOf = async () => (await prisma.orgMembership.findUniqueOrThrow({ where: { householdId: active } })).status;
        expect((await grant({ householdId: active, year: YEAR, reason: 'Paid by check' })).status).toBe(409);
        expect((await post({ householdId: active, active: false, reason: 'staff account' })).status).toBe(200);
        expect(await statusOf()).toBe('REVOKED');
        expect((await post({ householdId: active, deny: true, reason: 'staff account' })).status).toBe(200);
        expect(await statusOf()).toBe('DENIED');
    });

    it('two Board members revoking at once: one revoke applies, the other changes nothing, one audit row', async () => {
        const second = await fixtureClient.person.create({
            data: { email: `board2-${TAG}@example.com`, name: 'Second Board Actor', isBoardMember: true, isHouseholdLead: true, household: { create: { name: `board2 ${TAG}` } } },
        });
        const householdId = await makeHousehold('revokerace');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date('2026-01-01'), householdId, status: 'ACTIVE' } });
        const revoke = (actorId: number) => {
            (getServerSession as jest.Mock).mockResolvedValueOnce({ user: { id: actorId, isBoardMember: true } });
            return post({ householdId, active: false, reason: `revoked by ${actorId}` });
        };

        const results = await Promise.all([revoke(boardId), revoke(second.id)]);

        expect(results.map((r) => r.status)).toEqual([200, 200]);
        const messages = await Promise.all(results.map(async (r) => (await r.json()).message));
        expect([...messages].sort()).toEqual(['Membership deactivated', 'No change needed']);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('REVOKED');

        const winner = messages[0] === 'Membership deactivated' ? boardId : second.id;
        const audits = await prisma.auditLog.findMany({ where: { tableName: 'OrgMembership', affectedEntityId: m.id } });
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ actorId: winner, oldData: { status: 'ACTIVE' }, newData: { status: 'REVOKED', reason: `revoked by ${winner}` } });
    });

    it('revoke never overwrites a deny that landed first', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
        const householdId = await makeHousehold('revokeafterdeny');
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: 'DENIED' } });
        const res = await post({ householdId, active: false, reason: 'payment lapsed' });
        expect(res.status).toBe(200);
        expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('DENIED');
    });
});
