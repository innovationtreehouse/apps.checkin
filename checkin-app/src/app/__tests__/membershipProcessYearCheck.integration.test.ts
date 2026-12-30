/**
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';

/**
 * The membership-year check migration, run statement by statement inside a
 * transaction that rolls back. The constraint is dropped first so rows without a
 * year can exist, as the previous release leaves them. Asserts:
 *   - a paid household row takes the year it bought
 *   - an unpaid household row and an agreement take the fixed 2026
 *   - a row that already has a year, a check review and a key-volunteer agreement are left alone
 *   - the constraint then refuses a joining application or household re-sign with no year
 */

const MIGRATION_SQL = path.join(
    __dirname,
    '../../../prisma/migrations/20261217120000_membership_process_year_check/migration.sql',
);

function migrationStatements(): string[] {
    return fs.readFileSync(MIGRATION_SQL, 'utf8')
        .replace(/^\s*--.*$/gm, '')
        .split(';')
        .map((statement) => statement.trim())
        .filter((statement) => statement && statement !== 'BEGIN' && statement !== 'COMMIT');
}

const TAG = 'membership-process-year-check-test';

class RollBack extends Error {}

type Row = Prisma.OrgMembershipProcessUncheckedCreateInput;

describe('membership year check migration', () => {
    const years: Record<string, number | null> = {};
    const refused: Record<string, boolean> = {};

    beforeAll(async () => {
        await fixtureClient.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('ALTER TABLE "OrgMembershipProcess" DROP CONSTRAINT "process_has_year"');

            const household = await tx.household.create({ data: { name: `${TAG} household` } });
            const membership = await tx.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: household.id, status: 'ACTIVE' } });
            const personId = (await tx.person.create({ data: { name: `${TAG} adult`, email: `adult-${TAG}@example.com`, isHouseholdLead: true, householdId: household.id } })).id;
            const app = (data: Omit<Row, 'orgMembershipId'>) => tx.orgMembershipProcess.create({ data: { orgMembershipId: membership.id, ...data } });
            const perPerson = (data: Omit<Row, 'subjectPersonId'>) => tx.orgMembershipProcess.create({ data: { subjectPersonId: personId, ...data } });

            const ids: Record<string, number> = {
                paid: (await app({ kind: 'RENEWAL', status: 'ACTIVE', paidAt: new Date('2027-01-10T12:00:00Z'), appliesToYear: 2025 })).id,
                unpaidJoin: (await app({ kind: 'INITIAL', status: 'ARCHIVED' })).id,
                unpaidRenewal: (await app({ kind: 'RENEWAL', status: 'ARCHIVED' })).id,
                stamped: (await app({ kind: 'RENEWAL', status: 'ARCHIVED', membershipYear: 2027 })).id,
                agreement: (await perPerson({ kind: 'PERSON_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION' })).id,
                checkReview: (await perPerson({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW' })).id,
                keyVolunteer: (await perPerson({ kind: 'KEY_VOLUNTEER_AGREEMENT', status: 'PENDING_EXTERNAL_ACTION' })).id,
            };

            for (const statement of migrationStatements()) await tx.$executeRawUnsafe(statement);

            for (const [key, id] of Object.entries(ids)) {
                years[key] = (await tx.orgMembershipProcess.findUniqueOrThrow({ where: { id } })).membershipYear;
            }

            const refuses = async (data: Row) => {
                await tx.$executeRawUnsafe('SAVEPOINT no_year');
                try {
                    await tx.orgMembershipProcess.create({ data });
                    return false;
                } catch (e) {
                    return String(e).includes('process_has_year');
                } finally {
                    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT no_year');
                }
            };
            refused.initial = await refuses({ kind: 'INITIAL', status: 'INTAKE', orgMembershipId: membership.id });
            refused.resign = await refuses({ kind: 'MEMBERSHIP_RESIGN', status: 'PENDING_EXTERNAL_ACTION', orgMembershipId: membership.id });
            refused.checkReview = await refuses({ kind: 'PERSON_BG', status: 'PENDING_BG_REVIEW', subjectPersonId: personId });

            throw new RollBack();
        }, { timeout: 30_000 }).catch((e: unknown) => {
            if (!(e instanceof RollBack)) throw e;
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('gives a paid application the year it bought', () => {
        expect(years.paid).toBe(2025);
    });

    it('gives an unpaid application and an agreement 2026', () => {
        expect(years.unpaidJoin).toBe(2026);
        expect(years.unpaidRenewal).toBe(2026);
        expect(years.agreement).toBe(2026);
    });

    it('leaves a row that already has a year, a check review and a key-volunteer agreement alone', () => {
        expect(years.stamped).toBe(2027);
        expect(years.checkReview).toBeNull();
        expect(years.keyVolunteer).toBeNull();
    });

    it('then refuses a joining application or household re-sign with no year, and not a check review', () => {
        expect(refused).toEqual({ initial: true, resign: true, checkReview: false });
    });
});
