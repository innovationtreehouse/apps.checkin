/**
 * @jest-environment node
 *
 * A place claimed at a $0 member price, on Postgres: active at once, its seat
 * taken off sale with the claim and put back when the Board or a lead of the
 * household ends the place. Also a lead ending a place in a program free for everyone.
 * The stock push is mocked so each seat change is visible.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { adjustProgramInventory } from '@/lib/shopify/stock';
import { enrollParticipant, exitParticipant, type EnrollmentActor } from '@/lib/programs/participantEnrollment';
import { zeroPricePlacesFor } from '@/lib/programs/memberPrice';
import { confirmReservation } from '@/lib/programs/reservations';
import { ProgramCapacityError } from '@/lib/program/capacity';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { WITH_EMERGENCY_CONTACT } from '@/test-helpers/emergencyContact';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn(async () => true), sendHandEnrollmentConfirmation: jest.fn() }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ openPersonAgreementOnEngage: jest.fn(async () => undefined) }));
jest.mock('@/lib/shopify/stock', () => ({
    ...jest.requireActual('@/lib/shopify/stock'),
    adjustProgramInventory: jest.fn(async () => true),
    changeProgramStockWith: jest.fn((...a: unknown[]) => jest.requireActual('@/test-helpers/stockWith').forwardStockWith(...a)),
}));

const TAG = 'member-free-place-test';
const adjust = jest.mocked(adjustProgramInventory);
const deltas = () => adjust.mock.calls.map(([, delta]) => delta);
const actor = (id: number, isBoardMember = false): EnrollmentActor => ({ id, isSysadmin: false, isBoardMember, isFinance: false });
const plain = { basis: null, orderId: '', note: '', override: false };

describe('a place at a $0 member price', () => {
    let restoreBoardSettings: () => Promise<void> = async () => {};
    let programId: number;
    let boardId: number;
    let member: { lead: number; kids: number[] };
    let nonMember: { lead: number; kids: number[] };
    const householdIds: number[] = [];

    async function family(name: string, isMember: boolean) {
        const lead = await fixtureClient.person.create({
            data: {
                name: `${name} lead`, email: `${name}-lead-${TAG}@example.com`, isHouseholdLead: true, isDeclaredAdult: true,
                household: {
                    create: {
                        name: `${name} ${TAG}`, ...WITH_EMERGENCY_CONTACT,
                        ...(isMember && { orgMembership: { create: { memberSince: new Date('2026-01-01'), status: 'ACTIVE' as const } } }),
                    },
                },
            },
        });
        householdIds.push(lead.householdId);
        const kids: number[] = [];
        for (const n of [1, 2]) {
            kids.push((await fixtureClient.person.create({
                data: { name: `${name} kid ${n}`, email: `${name}-kid${n}-${TAG}@example.com`, dateOfBirth: new Date('2015-01-01'), householdId: lead.householdId },
            })).id);
        }
        return { lead: lead.id, kids };
    }

    const rowOf = (personId: number) => prisma.programParticipant.findUniqueOrThrow({ where: { programId_personId: { programId, personId } } });

    beforeAll(async () => {
        restoreBoardSettings = await snapshotBoardSettings();
        // No year boundary, so an active membership covers the program.
        await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: { orgMembershipYearBoundary: null, programStoreClosedAt: null } });
        const board = await fixtureClient.person.create({
            data: { name: 'Free Place Board', email: `board-${TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: `board ${TAG}` } } },
        });
        boardId = board.id;
        householdIds.push(board.householdId);
        member = await family('member', true);
        nonMember = await family('nonmember', false);
        programId = (await prisma.program.create({
            data: {
                leadMentorId: boardId, appliesToYear: 2099, startAt: new Date('2099-01-01'), endAt: new Date('2099-12-31'), enrollmentStatus: 'OPEN',
                ...fixtureProgramName(TAG), orgMemberPriceCents: 0, nonOrgMemberPriceCents: 5000, maxParticipants: 2, shopifyVariantId: `variant-${TAG}`,
            },
        })).id;
    });

    beforeEach(() => adjust.mockClear());

    afterEach(async () => {
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await prisma.auditLog.deleteMany({ where: { tableName: 'ProgramParticipant', secondaryAffectedEntity: programId } });
    });

    afterAll(async () => {
        await prisma.program.delete({ where: { id: programId } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
        await prisma.emergencyContact.deleteMany({ where: { householdId: { in: householdIds } } });
        await prisma.person.deleteMany({ where: { householdId: { in: householdIds } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    it.each(['withdraw', 'remove'] as const)('takes the seat off sale with the claim and puts it back once on %s', async (mode) => {
        const [kid] = member.kids;
        await enrollParticipant(programId, kid, plain, actor(member.lead));
        const row = await rowOf(kid);
        expect(row).toMatchObject({ status: 'ACTIVE', pendingSince: null, shopifyOrderId: null, enrollmentBasis: 'COMP' });
        expect(row.seatTakenWithoutSaleAt).not.toBeNull();
        expect(deltas()).toEqual([-1]);

        const exit = () => exitParticipant(programId, kid, { reason: 'moved away', mode }, actor(boardId, true));
        expect(await exit()).toEqual({});
        await exit();
        expect(deltas()).toEqual([-1, 1]);
    });

    describe('ended by the family', () => {
        const BOARD_ONLY = { refused: { status: 403, error: 'Only the Board can withdraw this person from this program; ask them.' } };
        const leave = (personId: number, by: number, mode?: 'withdraw' | 'remove') => exitParticipant(programId, personId, { reason: '', mode }, actor(by));
        const claim = (kid: number) => enrollParticipant(programId, kid, plain, actor(member.lead));

        it.each(['withdraw', 'remove'] as const)('its lead ends it by %s, with one audit row, and the seat returns once', async (mode) => {
            const [kid] = member.kids;
            await claim(kid);
            expect(await zeroPricePlacesFor(programId, member.lead)).toEqual([kid]);
            expect(await zeroPricePlacesFor(programId, nonMember.lead)).toEqual([]);

            expect(await leave(kid, member.lead, mode)).toEqual({});
            expect(await leave(kid, member.lead, mode)).toEqual({ idempotent: true });
            expect(deltas()).toEqual([-1, 1]);
            expect(await prisma.auditLog.count({
                where: { tableName: 'ProgramParticipant', secondaryAffectedEntity: programId, affectedEntityId: kid, action: mode === 'remove' ? 'DELETE' : 'EDIT' },
            })).toBe(1);
            expect(await zeroPricePlacesFor(programId, member.lead)).toEqual([]);
        });

        it('its lead ends it after the member price has gone up', async () => {
            const [kid] = member.kids;
            await claim(kid);
            await prisma.program.update({ where: { id: programId }, data: { orgMemberPriceCents: 4000 } });
            try {
                expect(await zeroPricePlacesFor(programId, member.lead)).toEqual([kid]);
                expect(await leave(kid, member.lead)).toEqual({});
                // Taken again at the new price, it is owed and no longer a $0 place.
                await claim(kid);
                expect(await rowOf(kid)).toMatchObject({ status: 'PENDING', claimedAtZeroPrice: false });
            } finally {
                await prisma.program.update({ where: { id: programId }, data: { orgMemberPriceCents: 0 } });
            }
        });

        it('refuses a lead of another household and a member who is not a lead', async () => {
            const [kid, sibling] = member.kids;
            await claim(kid);
            for (const by of [nonMember.lead, sibling]) {
                expect(await leave(kid, by)).toEqual({ refused: { status: 403, error: 'Forbidden: Not authorized to remove this participant' } });
            }
            expect(await rowOf(kid)).toMatchObject({ status: 'ACTIVE' });
        });

        it('refuses a place the Board comped, though its price and basis read the same', async () => {
            const [kid] = member.kids;
            await enrollParticipant(programId, kid, { ...plain, basis: 'COMP' }, actor(boardId, true));
            expect(await rowOf(kid)).toMatchObject({ status: 'ACTIVE', enrollmentBasis: 'COMP', claimedAtZeroPrice: false });
            expect(await zeroPricePlacesFor(programId, member.lead)).toEqual([]);
            expect(await leave(kid, member.lead)).toEqual(BOARD_ONLY);
        });

        // A server on the previous release can leave the mark on a place that was since paid for or approved.
        it.each([
            ['paid by a store order', { shopifyOrderId: '987654', enrollmentBasis: null }],
            ['paid outside the store', { enrollmentBasis: 'OUTSIDE_PAYMENT' as const }],
            ['approved for a plan or scholarship', { wasOrgMemberAtApproval: true, enrollmentBasis: null }],
        ])('refuses a place %s, even with a stale mark', async (_label, columns) => {
            const [kid] = member.kids;
            await fixtureClient.programParticipant.create({ data: { programId, personId: kid, status: 'ACTIVE', claimedAtZeroPrice: true, ...columns } });
            expect(await zeroPricePlacesFor(programId, member.lead)).toEqual([]);
            expect(await leave(kid, member.lead)).toEqual(BOARD_ONLY);
        });
    });

    describe('in a program free for everyone', () => {
        const BOARD_ONLY = { refused: { status: 403, error: 'Only the Board can withdraw this person from this program; ask them.' } };
        const leave = (personId: number, by: number, mode?: 'withdraw' | 'remove') => exitParticipant(programId, personId, { reason: '', mode }, actor(by));
        const setFullPrice = (nonOrgMemberPriceCents: number) => prisma.program.update({ where: { id: programId }, data: { nonOrgMemberPriceCents } });

        beforeEach(() => setFullPrice(0));
        afterEach(() => setFullPrice(5000));

        it.each(['withdraw', 'remove'] as const)('a lead ends their child\'s place by %s', async (mode) => {
            const [kid] = nonMember.kids;
            await enrollParticipant(programId, kid, plain, actor(nonMember.lead));
            expect(await rowOf(kid)).toMatchObject({ status: 'ACTIVE', enrollmentBasis: null, claimedAtZeroPrice: false });
            expect(await zeroPricePlacesFor(programId, nonMember.lead)).toEqual([kid]);

            expect(await leave(kid, nonMember.lead, mode)).toEqual({});
            expect(await prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId: kid } }, select: { status: true } }))
                .toEqual(mode === 'remove' ? null : { status: 'WITHDRAWN' });
            expect(await zeroPricePlacesFor(programId, nonMember.lead)).toEqual([]);
        });

        it('refuses a sibling, a lead of another household and the child, and offers none of them the place', async () => {
            const [kid, sibling] = nonMember.kids;
            await enrollParticipant(programId, kid, plain, actor(nonMember.lead));
            for (const by of [sibling, member.lead, kid]) {
                expect(await zeroPricePlacesFor(programId, by)).toEqual([]);
                expect(await leave(kid, by)).toMatchObject({ refused: { status: 403 } });
            }
            expect(await rowOf(kid)).toMatchObject({ status: 'ACTIVE' });
        });

        it('refuses the lead when the program is priced after the request read it as free', async () => {
            const [kid] = nonMember.kids;
            await enrollParticipant(programId, kid, plain, actor(nonMember.lead));
            const readAsFree = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
            await setFullPrice(5000);
            const read = jest.spyOn(prisma.program, 'findUnique').mockResolvedValueOnce(readAsFree);
            try {
                expect(await leave(kid, nonMember.lead)).toEqual(BOARD_ONLY);
            } finally {
                read.mockRestore();
            }
            expect(await zeroPricePlacesFor(programId, nonMember.lead)).toEqual([]);
            expect(await rowOf(kid)).toMatchObject({ status: 'ACTIVE' });
        });

        it('a lead ends a place the Board comped while the program was priced, and its seat returns', async () => {
            const [kid] = nonMember.kids;
            await setFullPrice(5000);
            await enrollParticipant(programId, kid, { ...plain, basis: 'COMP' }, actor(boardId, true));
            await setFullPrice(0);
            expect(await zeroPricePlacesFor(programId, nonMember.lead)).toEqual([kid]);
            expect(await leave(kid, nonMember.lead)).toEqual({});
            expect(deltas()).toEqual([-1, 1]);
        });

        it.each([
            ['paid by a store order', { shopifyOrderId: '987655' }],
            ['paid outside the store', { enrollmentBasis: 'OUTSIDE_PAYMENT' as const }],
            ['approved for a plan or scholarship', { wasOrgMemberAtApproval: false }],
        ])('refuses a place %s before the program became free', async (_label, columns) => {
            const [kid] = nonMember.kids;
            await fixtureClient.programParticipant.create({ data: { programId, personId: kid, status: 'ACTIVE', ...columns } });
            expect(await zeroPricePlacesFor(programId, nonMember.lead)).toEqual([]);
            expect(await leave(kid, nonMember.lead)).toEqual(BOARD_ONLY);
        });
    });

    it('seats siblings up to capacity, then refuses the next claim without touching stock', async () => {
        for (const kid of member.kids) await enrollParticipant(programId, kid, plain, actor(member.lead));
        expect(deltas()).toEqual([-1, -1]);
        await expect(enrollParticipant(programId, member.lead, plain, actor(member.lead))).rejects.toThrow(ProgramCapacityError);
        expect(deltas()).toEqual([-1, -1]);
    });

    it('leaves a non-member to pay, with the seat still on sale', async () => {
        const [kid] = nonMember.kids;
        await enrollParticipant(programId, kid, plain, actor(nonMember.lead));
        expect(await rowOf(kid)).toMatchObject({ status: 'PENDING', enrollmentBasis: null, seatTakenWithoutSaleAt: null });
        expect(deltas()).toEqual([]);
    });

    it.each(['SCHOLARSHIP', 'PAYMENT_PLAN'] as const)('asks a family confirming a reserved place to pay in full, though an approved %s covered the run before', async (kind) => {
        const [kid] = nonMember.kids;
        const previous = await prisma.program.create({
            data: { leadMentorId: boardId, appliesToYear: 2098, startAt: new Date('2098-01-01'), endAt: new Date('2098-12-31'), ...fixtureProgramName(`${TAG} previous`), nonOrgMemberPriceCents: 5000 },
        });
        try {
            await prisma.program.update({ where: { id: programId }, data: { previousRunId: previous.id } });
            const approved = await fixtureClient.programParticipant.create({
                data: { programId: previous.id, personId: kid, status: 'ACTIVE', pendingSince: null, scholarshipRequestKind: kind, wasOrgMemberAtApproval: false, seatTakenWithoutSaleAt: new Date() },
            });
            await fixtureClient.programParticipant.create({ data: { programId, personId: kid, status: 'RESERVED', pendingSince: null, reservedById: boardId, reservedAt: new Date() } });

            await confirmReservation(programId, kid, actor(nonMember.lead));

            expect(await rowOf(kid)).toMatchObject({
                status: 'PENDING', isPaymentPlanRequested: false, scholarshipRequestKind: null, feeHelpRequest: 'NONE',
                wasOrgMemberAtApproval: null, inventoryHeldAt: null, seatTakenWithoutSaleAt: null, enrollmentBasis: null,
            });
            expect(await prisma.programParticipant.findUnique({ where: { programId_personId: { programId: previous.id, personId: kid } } })).toEqual(approved);
        } finally {
            await prisma.program.update({ where: { id: programId }, data: { previousRunId: null } });
            await fixtureClient.programParticipant.deleteMany({ where: { programId: previous.id } });
            await prisma.program.delete({ where: { id: previous.id } });
        }
    });

    it('seats a reserved member on confirming', async () => {
        const [kid] = member.kids;
        await fixtureClient.programParticipant.create({ data: { programId, personId: kid, status: 'RESERVED', pendingSince: null, reservedById: boardId, reservedAt: new Date() } });
        await confirmReservation(programId, kid, actor(member.lead));
        const row = await rowOf(kid);
        expect(row).toMatchObject({ status: 'ACTIVE', enrollmentBasis: 'COMP' });
        expect(row.seatTakenWithoutSaleAt).not.toBeNull();
        expect(deltas()).toEqual([-1]);
    });
});
