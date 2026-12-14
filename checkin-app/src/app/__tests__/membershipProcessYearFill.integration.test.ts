/**
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';

/**
 * Release 1's membership-year fill. Runs the migration's OWN fill statements
 * (extracted between its markers) and asserts:
 *   - a paid household row takes the year it bought
 *   - every unpaid household row takes the fixed 2026, whenever it was created,
 *     with or without a membership-year boundary
 *   - an agreement signed before July 15, 2026 on the org's calendar day is 2025,
 *     on or after it 2026; an open one is 2026; one closed unsigned is 2025
 *   - a row that already has a year, and a check review, are left alone
 *   - a second run changes nothing
 */

const MIGRATION_SQL = path.join(
    __dirname,
    '../../../prisma/migrations/20261203120000_membership_process_year/migration.sql',
);

function fillStatements(): string[] {
    const raw = fs.readFileSync(MIGRATION_SQL, 'utf8');
    const afterStart = raw.split('-- >>> YEAR FILL START')[1];
    return afterStart
        .slice(afterStart.indexOf('\n') + 1)
        .split('-- <<< YEAR FILL END')[0]
        .replace(/^\s*--.*$/gm, '')
        .split(';')
        .map((statement) => statement.trim())
        .filter(Boolean);
}

async function runFill(): Promise<number> {
    let changed = 0;
    for (const statement of fillStatements()) changed += await prisma.$executeRawUnsafe(statement);
    return changed;
}

const TAG = 'membership-process-year-fill-test';

describe('membership year fill (release 1)', () => {
    let restoreBoardSettings: () => Promise<void> = async () => {};
    let restoreTimezone: string | null = null;
    let householdId: number;
    let personId: number;
    const ids: Record<string, number> = {};

    beforeAll(async () => {
        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, orgMembershipYearBoundary: null }, update: { orgMembershipYearBoundary: null } });
        restoreTimezone = (await prisma.appSettings.findUnique({ where: { id: 1 } }))?.timezone ?? null;
        await prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, timezone: 'America/Chicago' }, update: { timezone: 'America/Chicago' } });

        const household = await prisma.household.create({ data: { name: `${TAG} household` } });
        householdId = household.id;
        const membership = await fixtureClient.orgMembership.create({ data: { householdId, status: 'ACTIVE' } });
        personId = (await fixtureClient.person.create({ data: { name: `${TAG} adult`, email: `adult-${TAG}@example.com`, householdId } })).id;

        type Row = Prisma.OrgMembershipProcessUncheckedCreateInput;
        const app = (data: Omit<Row, 'orgMembershipId'>) => fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: membership.id, ...data } });
        const agreement = (data: Omit<Row, 'kind' | 'subjectPersonId'>) => fixtureClient.orgMembershipProcess.create({ data: { kind: 'PERSON_AGREEMENT', subjectPersonId: personId, ...data } });

        ids.paid = (await app({ kind: 'RENEWAL', status: 'ACTIVE', paidAt: new Date('2025-07-30T12:00:00Z'), appliesToYear: 2024 })).id;
        ids.unpaidJoin = (await app({ kind: 'INITIAL', status: 'ARCHIVED', createdAt: new Date('2025-06-20T12:00:00Z') })).id;
        ids.unpaidRenewal = (await app({ kind: 'RENEWAL', status: 'ARCHIVED', createdAt: new Date('2026-11-01T12:00:00Z') })).id;
        ids.stamped = (await app({ kind: 'RENEWAL', status: 'ARCHIVED', membershipYear: 2027 })).id;
        ids.checkReview = (await prisma.orgMembershipProcess.create({ data: { kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', subjectPersonId: personId } })).id;
        // 04:30Z on 15 July is still 14 July in Chicago; 05:30Z is 15 July.
        ids.signedBefore = (await agreement({ status: 'ACTIVE', contractSignedAt: new Date('2026-07-15T04:30:00Z') })).id;
        ids.signedOnCutoff = (await agreement({ status: 'ACTIVE', contractSignedAt: new Date('2026-07-15T05:30:00Z') })).id;
        ids.open = (await agreement({ status: 'PENDING_EXTERNAL_ACTION', createdAt: new Date('2025-10-01T12:00:00Z') })).id;
        ids.closedUnsigned = (await agreement({ status: 'ARCHIVED', createdAt: new Date('2026-10-01T12:00:00Z') })).id;

        await runFill();
    });

    afterAll(async () => {
        await prisma.orgMembershipProcess.deleteMany({ where: { id: { in: Object.values(ids) } } });
        await prisma.person.deleteMany({ where: { householdId } });
        await prisma.orgMembership.deleteMany({ where: { householdId } });
        await prisma.household.deleteMany({ where: { id: householdId } });
        if (restoreTimezone !== null) await prisma.appSettings.update({ where: { id: 1 }, data: { timezone: restoreTimezone } });
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    const yearOf = async (key: string) => (await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: ids[key] } })).membershipYear;

    it('gives a paid application the year it bought', async () => {
        expect(await yearOf('paid')).toBe(2024);
    });

    it('gives every unpaid application 2026, whenever it was created and with no boundary set', async () => {
        expect(await yearOf('unpaidJoin')).toBe(2026);
        expect(await yearOf('unpaidRenewal')).toBe(2026);
    });

    it("dates a signed agreement by the July 15, 2026 cutoff on the org's calendar day", async () => {
        expect(await yearOf('signedBefore')).toBe(2025);
        expect(await yearOf('signedOnCutoff')).toBe(2026);
    });

    it('gives an open agreement 2026 and one closed unsigned 2025', async () => {
        expect(await yearOf('open')).toBe(2026);
        expect(await yearOf('closedUnsigned')).toBe(2025);
    });

    it('leaves a row that already has a year, and a check review, alone', async () => {
        expect(await yearOf('stamped')).toBe(2027);
        expect(await yearOf('checkReview')).toBeNull();
    });

    it('changes nothing on a second run', async () => {
        expect(await runFill()).toBe(0);
    });
});
