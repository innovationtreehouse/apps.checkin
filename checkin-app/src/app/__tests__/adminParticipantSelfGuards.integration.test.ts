/**
 * @jest-environment node
 */
/**
 * The board and sysadmin participant routes keep the own-household rule and the
 * denied-household rule: an email change is the board's, with a reason, and never
 * for the actor's own household; nobody adds a person to, or promotes a lead in,
 * their own household or a DENIED one through the privileged path.
 */

import { PUT as PARTICIPANT_PUT } from '@/app/api/membership-ops/people/[id]/route';
import { POST as PARTICIPANT_POST } from '@/app/api/membership-ops/people/route';
import { POST as LEAD_POST } from '@/app/api/household/lead/route';
import { PATCH as MEMBER_PATCH } from '@/app/api/household/member/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { OWN_HOUSEHOLD_EMAIL_CHANGE_REFUSAL, SELF_GRANT_REFUSAL_TABLE } from '@/lib/membership/selfGrantGuard';
import { saveIntake } from '@/lib/membership/intake';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'admin-self-guard-test';

function jsonReq(method: string, body: unknown) {
    return new Request('http://localhost:4000/x', { method, body: JSON.stringify(body) }) as never;
}
const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const actAs = (id: number, roles: { isSysadmin?: boolean; isBoardMember?: boolean }) =>
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: false, ...roles } });

describe('admin participant routes keep the own-household and denied rules', () => {
    let boardId: number, sysadminId: number, spouseId: number, outsiderId: number, deniedMemberId: number;
    let ownHouseholdId: number, otherHouseholdId: number, deniedHouseholdId: number;
    let deniedLeadId: number;

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        const people = await prisma.person.findMany({ where: { OR: [{ householdId: { in: ids } }, { email: { contains: TAG } }] }, select: { id: true, householdId: true } });
        const personIds = people.map((p) => p.id);
        const allHouseholdIds = [...new Set([...ids, ...people.map((p) => p.householdId)])];
        await prisma.paymentException.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: personIds } }, { affectedEntityId: { in: personIds } }] } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: allHouseholdIds } });
        await prisma.person.deleteMany({ where: { id: { in: personIds } } });
        await prisma.household.deleteMany({ where: { id: { in: allHouseholdIds } } });
    }

    async function lastRefusal(actorId: number) {
        const row = await prisma.auditLog.findFirst({ where: { actorId, tableName: SELF_GRANT_REFUSAL_TABLE }, orderBy: { id: 'desc' } });
        return row?.newData as { reason: string; table: string; attempted: Record<string, unknown> } | undefined;
    }

    beforeAll(async () => {
        await wipe();
        const own = await fixtureClient.household.create({ data: { name: `Own ${TAG}`, orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'ACTIVE' } } } });
        const other = await fixtureClient.household.create({ data: { name: `Other ${TAG}`, orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'ACTIVE' } } } });
        const denied = await fixtureClient.household.create({ data: { name: `Denied ${TAG}`, orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'DENIED' } } } });
        ownHouseholdId = own.id;
        otherHouseholdId = other.id;
        deniedHouseholdId = denied.id;
        // The people under test start as ordinary members, beside a lead of their household.
        await fixtureClient.person.create({ data: { email: `own-lead-${TAG}@example.com`, name: 'Own Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId: own.id } });
        await fixtureClient.person.create({ data: { email: `other-lead-${TAG}@example.com`, name: 'Other Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId: other.id } });
        deniedLeadId = (await fixtureClient.person.create({ data: { email: `denied-lead-${TAG}@example.com`, name: 'Denied Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId: denied.id } })).id;
        boardId = (await fixtureClient.person.create({ data: { email: `board-${TAG}@example.com`, name: 'Board', isBoardMember: true, isSysadmin: true, isDeclaredAdult: true, householdId: own.id } })).id;
        spouseId = (await fixtureClient.person.create({ data: { email: `spouse-${TAG}@example.com`, name: 'Spouse', isDeclaredAdult: true, householdId: own.id } })).id;
        outsiderId = (await fixtureClient.person.create({ data: { email: `outsider-${TAG}@example.com`, name: 'Outsider', isDeclaredAdult: true, householdId: other.id } })).id;
        deniedMemberId = (await fixtureClient.person.create({ data: { email: `denied-${TAG}@example.com`, name: 'Denied', isDeclaredAdult: true, householdId: denied.id } })).id;
        sysadminId = (await fixtureClient.person.create({ data: { email: `sysadmin-${TAG}@example.com`, name: 'Sysadmin', isSysadmin: true, householdId: await householdWithLead(fixtureClient, { name: `Sysadmin ${TAG}` }) } })).id;
    });

    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    describe('participant email PUT', () => {
        it('refuses a sysadmin who is not on the board', async () => {
            actAs(sysadminId, { isSysadmin: true });
            const res = await PARTICIPANT_PUT(jsonReq('PUT', { email: `taken-${TAG}@example.com`, emailChangeReason: 'typo' }), params(outsiderId));
            expect(res.status).toBe(403);
            expect((await prisma.person.findUnique({ where: { id: outsiderId } }))?.email).toBe(`outsider-${TAG}@example.com`);
        });

        it('lets a sysadmin save other fields when the email is resent unchanged', async () => {
            actAs(sysadminId, { isSysadmin: true });
            const res = await PARTICIPANT_PUT(jsonReq('PUT', { name: 'Outsider', email: `OUTSIDER-${TAG}@example.com` }), params(outsiderId));
            expect(res.status).toBe(200);
        });

        it('refuses a board change with no reason', async () => {
            actAs(boardId, { isSysadmin: true, isBoardMember: true });
            const res = await PARTICIPANT_PUT(jsonReq('PUT', { email: `new-${TAG}@example.com`, emailChangeReason: '   ' }), params(outsiderId));
            expect(res.status).toBe(400);
            expect((await prisma.person.findUnique({ where: { id: outsiderId } }))?.email).toBe(`outsider-${TAG}@example.com`);
        });

        it('refuses a board member changing their own household’s email', async () => {
            actAs(boardId, { isSysadmin: true, isBoardMember: true });
            const res = await PARTICIPANT_PUT(jsonReq('PUT', { email: `redirect-${TAG}@example.com`, emailChangeReason: 'asked' }), params(spouseId));
            expect(res.status).toBe(403);
            expect((await res.json()).error).toBe(OWN_HOUSEHOLD_EMAIL_CHANGE_REFUSAL);
            expect((await prisma.person.findUnique({ where: { id: spouseId } }))?.email).toBe(`spouse-${TAG}@example.com`);
            expect(await lastRefusal(boardId)).toEqual(expect.objectContaining({ reason: 'own_household', table: 'Person', attempted: { email: `redirect-${TAG}@example.com` } }));
        });

        it('saves a board change for someone outside the household and audits the reason', async () => {
            actAs(boardId, { isSysadmin: true, isBoardMember: true });
            const res = await PARTICIPANT_PUT(jsonReq('PUT', { email: `moved-${TAG}@example.com`, emailChangeReason: ' New address, confirmed by phone ' }), params(outsiderId));
            expect(res.status).toBe(200);
            expect((await prisma.person.findUnique({ where: { id: outsiderId } }))?.email).toBe(`moved-${TAG}@example.com`);
            const audit = await prisma.auditLog.findFirst({ where: { actorId: boardId, tableName: 'Person', affectedEntityId: outsiderId, action: 'EDIT' }, orderBy: { id: 'desc' } });
            expect(audit?.newData).toEqual(expect.objectContaining({ email: `moved-${TAG}@example.com`, emailChangeReason: 'New address, confirmed by phone' }));
        });
    });

    describe('participant create POST', () => {
        beforeEach(() => actAs(boardId, { isSysadmin: true, isBoardMember: true }));

        it('refuses adding a person to the actor’s own household', async () => {
            const res = await PARTICIPANT_POST(jsonReq('POST', { name: `Added ${TAG}`, householdId: ownHouseholdId, over25: true }));
            expect(res.status).toBe(403);
            expect(await prisma.person.count({ where: { name: `Added ${TAG}` } })).toBe(0);
            expect(await lastRefusal(boardId)).toEqual(expect.objectContaining({ reason: 'own_household', attempted: { householdId: ownHouseholdId, name: `Added ${TAG}` } }));
        });

        it('refuses adding a child under a parent in the actor’s own household', async () => {
            const res = await PARTICIPANT_POST(jsonReq('POST', { name: `Child ${TAG}`, parentEmail: `spouse-${TAG}@example.com`, dob: '2015-01-01' }));
            expect(res.status).toBe(403);
            expect(await prisma.person.count({ where: { name: `Child ${TAG}` } })).toBe(0);
        });

        it('finds the parent by a case variant of their address', async () => {
            const res = await PARTICIPANT_POST(jsonReq('POST', { name: `Cased ${TAG}`, parentEmail: ` Spouse-${TAG}@Example.com `, parentName: 'Spouse', dob: '2015-01-01' }));
            expect(res.status).toBe(403);
            expect(await prisma.person.count({ where: { name: `Cased ${TAG}` } })).toBe(0);
        });

        it('refuses adding a person to a DENIED household and raises it to the board', async () => {
            const res = await PARTICIPANT_POST(jsonReq('POST', { name: `Denied add ${TAG}`, householdId: deniedHouseholdId, over25: true }));
            expect(res.status).toBe(409);
            expect(await prisma.person.count({ where: { name: `Denied add ${TAG}` } })).toBe(0);
            expect(await prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', personId: deniedLeadId } })).toBe(1);
        });

        it('adds a person to another household', async () => {
            const res = await PARTICIPANT_POST(jsonReq('POST', { name: `Joined ${TAG}`, householdId: otherHouseholdId, over25: true }));
            expect(res.status).toBe(200);
            expect((await prisma.person.findFirst({ where: { name: `Joined ${TAG}` } }))?.householdId).toBe(otherHouseholdId);
        });
    });

    describe('household member PATCH lead promotion', () => {
        it('refuses a sysadmin who does not lead their household', async () => {
            actAs(boardId, { isSysadmin: true, isBoardMember: true });
            const res = await MEMBER_PATCH(jsonReq('PATCH', { personId: spouseId, isLead: true }));
            expect(res.status).toBe(403);
            expect((await prisma.person.findUnique({ where: { id: spouseId } }))?.isHouseholdLead).toBe(false);
        });

        it('saves the edit but makes nobody a lead of a DENIED household', async () => {
            actAs(deniedLeadId, {});
            const res = await MEMBER_PATCH(jsonReq('PATCH', { personId: deniedMemberId, isLead: true, name: 'Denied Renamed' }));
            expect(res.status).toBe(200);
            expect((await res.json()).leadRejection).toMatch(/denied membership/);
            const member = await prisma.person.findUnique({ where: { id: deniedMemberId } });
            expect(member?.isHouseholdLead).toBe(false);
            expect(member?.name).toBe('Denied Renamed');
        });
    });

    describe('intake save', () => {
        it('a DENIED household re-saving its standing second guardian gets no rejection and no board alert', async () => {
            const household = await fixtureClient.household.create({ data: { name: `Denied intake ${TAG}`, orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'DENIED' } } } });
            const first = await fixtureClient.person.create({ data: { email: `intake-first-${TAG}@example.com`, name: 'First Guardian', isDeclaredAdult: true, isHouseholdLead: true, householdId: household.id } });
            const second = await fixtureClient.person.create({ data: { email: `intake-second-${TAG}@example.com`, name: 'Second Guardian', isDeclaredAdult: true, isHouseholdLead: true, householdId: household.id } });

            const { rejections } = await saveIntake(first.id, { secondaryParent: { id: second.id, name: 'Second Guardian' } });

            expect(rejections).toEqual([]);
            expect(await prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', personId: { in: [first.id, second.id] } } })).toBe(0);
        });
    });

    describe('household lead POST', () => {
        it('refuses a board member making themself a lead', async () => {
            actAs(boardId, { isSysadmin: true, isBoardMember: true });
            const res = await LEAD_POST(jsonReq('POST', { personId: boardId }));
            expect(res.status).toBe(403);
            expect((await prisma.person.findUnique({ where: { id: boardId } }))?.isHouseholdLead).toBe(false);
            expect(await lastRefusal(boardId)).toEqual(expect.objectContaining({ reason: 'own_household', attempted: { isHouseholdLead: true } }));
        });

        it('refuses promoting a lead in a DENIED household', async () => {
            actAs(sysadminId, { isSysadmin: true });
            const res = await LEAD_POST(jsonReq('POST', { personId: deniedMemberId }));
            expect(res.status).toBe(409);
            expect((await prisma.person.findUnique({ where: { id: deniedMemberId } }))?.isHouseholdLead).toBe(false);
        });

        it('treats an existing lead of a DENIED household as already a lead, with no board alert', async () => {
            const lead = await fixtureClient.person.create({ data: { email: `standing-lead-${TAG}@example.com`, name: 'Standing Lead', isDeclaredAdult: true, isHouseholdLead: true, householdId: deniedHouseholdId } });
            const alertsBefore = await prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', personId: lead.id } });
            actAs(sysadminId, { isSysadmin: true });
            const res = await LEAD_POST(jsonReq('POST', { personId: lead.id }));
            expect(res.status).toBe(200);
            expect((await res.json()).message).toBe('This household member is already a lead');
            expect(await prisma.paymentException.count({ where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', personId: lead.id } })).toBe(alertsBefore);
        });

        it('promotes a lead in another household', async () => {
            actAs(sysadminId, { isSysadmin: true });
            const res = await LEAD_POST(jsonReq('POST', { personId: outsiderId }));
            expect(res.status).toBe(200);
            expect((await prisma.person.findUnique({ where: { id: outsiderId } }))?.isHouseholdLead).toBe(true);
        });

        it('lets a lead promote within their own household', async () => {
            await prisma.person.update({ where: { id: spouseId }, data: { isHouseholdLead: true } });
            // Room under the two-lead limit for the promotion below.
            await prisma.person.updateMany({ where: { householdId: ownHouseholdId, id: { not: spouseId } }, data: { isHouseholdLead: false } });
            actAs(spouseId, {});
            const res = await LEAD_POST(jsonReq('POST', { personId: boardId }));
            expect(res.status).toBe(200);
            expect((await prisma.person.findUnique({ where: { id: boardId } }))?.isHouseholdLead).toBe(true);
        });
    });
});
