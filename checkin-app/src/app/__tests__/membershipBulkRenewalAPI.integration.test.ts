/**
 * @jest-environment node
 */
/**
 * Integration tests for the board's yearly "Open renewals" button: inside the
 * renewal window it opens a renewal for every ACTIVE household not already handled
 * this cycle (F-34), and refuses outside the window or while the coming year has
 * no membership product.
 */

import { POST as BULK } from '@/app/api/settings/membership/bulk-open-renewals/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { sendEmail } from '@/lib/email';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { liveMembershipYear, membershipYearCycle } from '@/lib/membership/renewal';
import { membershipYearLabel } from '@/lib/programYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'bulk-renewal-test';

function asSysadmin(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: true, isBoardMember: false } });
}
function asBoard(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: true } });
}
function asPlain(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: false } });
}
function jsonReq(body?: unknown) {
    return new Request('http://localhost:4000/x', { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) }) as never;
}

describe('Bulk renewal migration', () => {
    let sysId: number, boardId: number, plainId: number;
    let mA: number, mB: number, mHandled: number;
    let restoreBoardSettings: () => Promise<void>;
    let comingYear: number;
    let prevComingRow: { membershipYear: number; shopifyVariantId: string; productUrl: string | null } | null = null;
    async function setComingRow() {
        await prisma.membershipYearVariant.upsert({
            where: { membershipYear: comingYear },
            create: { membershipYear: comingYear, shopifyVariantId: '990000000001655' },
            update: { shopifyVariantId: '990000000001655' },
        });
    }

    /** A boundary `daysAhead` from today (the window opens two months before it). */
    async function setBoundaryDaysAhead(daysAhead: number) {
        const d = new Date(Date.now() + daysAhead * 86_400_000);
        const boundary = new Date(Date.UTC(2000, d.getUTCMonth(), d.getUTCDate()));
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, standardMembershipFeeCents: 0, volunteerMembershipFeeCents: 0, orgMembershipYearBoundary: boundary },
            update: { orgMembershipYearBoundary: boundary },
        });
        return boundary;
    }
    let preMaxProcessId = 0;

    async function makeActive(label: string) {
        const hh = await prisma.household.create({ data: { name: `${label} ${TAG}` } });
        const m = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status: 'ACTIVE' } });
        return m.id;
    }

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { OR: [{ name: { contains: TAG } }, { householdMembers: { some: { email: { contains: TAG } } } }] }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: { in: ids } } } });
            await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
        await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { email: { contains: TAG } } } } } });
    }

    beforeAll(async () => {
        const maxRow = await prisma.orgMembershipProcess.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
        preMaxProcessId = maxRow?.id ?? 0;
        restoreBoardSettings = await snapshotBoardSettings();
        await wipe();
        sysId = (await fixtureClient.person.create({ data: { email: `sys-${TAG}@example.com`, name: 'Sys', isSysadmin: true, isHouseholdLead: true, household: { create: { name: `Sys HH ${TAG}` } } } })).id;
        boardId = (await fixtureClient.person.create({ data: { email: `board-${TAG}@example.com`, name: 'Board', isBoardMember: true, isHouseholdLead: true, household: { create: { name: `Board HH ${TAG}` } } } })).id;
        plainId = (await fixtureClient.person.create({ data: { email: `plain-${TAG}@example.com`, name: 'Plain', householdId: await householdWithLead(fixtureClient, { name: `Plain HH ${TAG}` }) } })).id;
        mA = await makeActive('A');
        mB = await makeActive('B');
        // Already renewed for the coming year inside this window: must not be billed again.
        mHandled = await makeActive('Handled');
        await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: mHandled, kind: 'RENEWAL', membershipYear: liveMembershipYear(new Date(Date.now() + 30 * 86_400_000), new Date()), ...applicationTracks('RENEWAL', 'ACTIVE'), stageEnteredAt: new Date(), appliesToYear: liveMembershipYear(new Date(Date.now() + 30 * 86_400_000), new Date()) } });
        comingYear = membershipYearCycle(await setBoundaryDaysAhead(30), new Date()).cycleStart.getUTCFullYear();
        prevComingRow = await prisma.membershipYearVariant.findUnique({ where: { membershipYear: comingYear } });
        await setComingRow();
    });

    afterAll(async () => {
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { gt: preMaxProcessId } } });
        await wipe();
        await prisma.membershipYearVariant.deleteMany({ where: { membershipYear: comingYear } });
        if (prevComingRow) await prisma.membershipYearVariant.create({ data: prevComingRow });
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    it('an unprivileged user is forbidden', async () => {
        asPlain(plainId);
        const res = await BULK(jsonReq({}));
        expect(res.status).toBe(403);
    });

    it('a board member opens PENDING_RENEWAL for all active members, idempotently, never emailing', async () => {
        (sendEmail as jest.Mock).mockClear();
        asBoard(boardId);

        const res = await BULK(jsonReq());
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.success).toBe(true);
        expect(data.opened).toBeGreaterThanOrEqual(2);

        const a = await prisma.orgMembershipProcess.findFirst({ where: { orgMembershipId: mA } });
        const b = await prisma.orgMembershipProcess.findFirst({ where: { orgMembershipId: mB } });
        expect(a?.status).toBe('PENDING_RENEWAL');
        expect(b?.status).toBe('PENDING_RENEWAL');
        expect(sendEmail as jest.Mock).not.toHaveBeenCalled();

        // Idempotent: a second press opens nothing new.
        const second = await BULK(jsonReq());
        expect((await second.json()).opened).toBe(0);
        const count = await prisma.orgMembershipProcess.count({ where: { orgMembershipId: mA } });
        expect(count).toBe(1);
    });

    it('skips a household already handled this cycle (no second renewal, no double billing)', async () => {
        asBoard(boardId);
        await BULK(jsonReq());
        const rows = await prisma.orgMembershipProcess.findMany({ where: { orgMembershipId: mHandled }, select: { status: true } });
        expect(rows).toEqual([{ status: 'ACTIVE' }]);
    });

    it('refuses outside the renewal window', async () => {
        asBoard(boardId);
        await setBoundaryDaysAhead(180);
        const res = await BULK(jsonReq());
        expect(res.status).toBe(409);
        await setBoundaryDaysAhead(30);
    });

    it('refuses while the coming year has no membership product, naming the year', async () => {
        asBoard(boardId);
        await prisma.membershipYearVariant.delete({ where: { membershipYear: comingYear } });
        try {
            const res = await BULK(jsonReq());
            expect(res.status).toBe(409);
            expect(JSON.stringify(await res.json())).toContain(membershipYearLabel(comingYear));
        } finally {
            await setComingRow();
        }
    });

    it('a isSysadmin may also trigger it', async () => {
        asSysadmin(sysId);
        const res = await BULK(jsonReq());
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.success).toBe(true);
        expect(typeof data.opened).toBe('number');
        expect(typeof data.skipped).toBe('number');
    });
});
