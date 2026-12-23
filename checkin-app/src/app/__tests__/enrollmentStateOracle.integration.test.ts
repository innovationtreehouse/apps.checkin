/**
 * @jest-environment node
 */
/**
 * Validator-oracle integration tests.
 *
 * Drives each real transition (T3, T3f, T3m, T4, T5, T6, T7/T9) against a real
 * DB through its OWNING code — the route handler / shared mutator that carries the
 * guard — then asserts the resulting row `classify`es to the expected state and
 * `validate`s clean. An activation that kept its hold must be refused by the database.
 *
 * The definition is non-behavioral: this proves the guards land rows exactly on
 * the named states, never off-diagram.
 */
import { POST as RequestPost } from '@/app/api/programs/[id]/request-payment-plan/route';
import { POST as ManualHoldPost } from '@/app/api/finance-ops/payment-plans/manual-hold/route';
import { POST as PlansPost } from '@/app/api/finance-ops/payment-plans/route';
import { POST as RefusePost } from '@/app/api/finance-ops/payment-plans/refuse/route';
import { activateProgramEnrollment } from '@/lib/programs/activateEnrollment';
import { deleteAndReleaseHold, withdrawParticipant } from '@/lib/program/capacity';
import { POST as EnrollPost } from '@/app/api/programs/[id]/participants/route';
import fs from 'fs';
import path from 'path';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import * as shopify from '@/lib/shopify/stock';

// Wrap only changeProgramStockWith (call-through) so one test can force a −1 that
// could not be recorded; SWC exports are non-configurable getters, so no spyOn.
jest.mock('@/lib/shopify/stock', () => {
    const actual = jest.requireActual('@/lib/shopify/stock');
    return { ...actual, changeProgramStockWith: jest.fn(actual.changeProgramStockWith) };
});
import { classify, validate, toRow, type EnrollmentStateName } from '@/lib/programs/enrollmentState';
import type { FeeHelpRequest } from '@/generated/prisma/client';
import { WITH_EMERGENCY_CONTACT } from '@/test-helpers/emergencyContact';
import { fixtureProgramName } from '@/test-helpers/programName';
import { spendFixtureSeat } from '@/test-helpers/programOrderSeat';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;

const TAG = 'enroll-oracle-test';

const FEE_HELP_MIGRATION = path.join(__dirname, '../../../prisma/migrations/20261222100000_fee_help_request_checks/migration.sql');

/** The migration's backfill statement. */
function backfillSql(): string {
    return fs.readFileSync(FEE_HELP_MIGRATION, 'utf8').split('-- >>> BACKFILL START')[1].split('-- >>> BACKFILL END')[0].trim();
}

/** What the backfill's CASE gives a row, read off the design. */
function feeHelpFromFlags(row: { status: string; req: boolean; den: boolean }, current: FeeHelpRequest): FeeHelpRequest {
    if (row.status !== 'PENDING') return 'NONE';
    if (row.req) return 'OPEN';
    if (current === 'DENIED' || row.den) return 'DENIED';
    return 'NONE';
}

describe('enrollment state — validator oracle over real transitions', () => {
    let programId: number;
    let selfId: number;
    let boardId: number;

    beforeAll(async () => {
        const self = await fixtureClient.person.create({
            // Adult DOB: the oracle drives self-service transitions (request a
            // payment plan), which only a known adult may do.
            data: {
                name: 'Oracle Self',
                email: `self-${TAG}@example.com`,
                dateOfBirth: new Date(Date.now() - (30 * 31556952000)),
                isHouseholdLead: true,
                household: { create: { name: 'HH', ...WITH_EMERGENCY_CONTACT } },
            },
        });
        selfId = self.id;
        const board = await fixtureClient.person.create({
            data: { name: 'Oracle Board', email: `board-${TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: 'HH', ...WITH_EMERGENCY_CONTACT } } },
        });
        boardId = board.id;
        // shopifyVariantId present so the apply-time hold logic engages (single pool).
        const program = await prisma.program.create({
            data: { leadMentorId: boardId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Oracle Program ${TAG}`), enrollmentStatus: 'OPEN', shopifyVariantId: 'dev-mock-variant-oracle' },
        });
        programId = program.id;
    });

    afterAll(async () => {
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await prisma.program.delete({ where: { id: programId } });
        const ids = [selfId, boardId];
        const people = await prisma.person.findMany({ where: { id: { in: ids } }, select: { householdId: true } });
        await prisma.person.deleteMany({ where: { id: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: people.map((p) => p.householdId) } } });
    });

    beforeEach(() => jest.clearAllMocks());

    // Seed the FROM row directly (setup, not a transition-under-test).
    async function seed(fields: { req: boolean; held: boolean; den: boolean; status?: 'PENDING' | 'ACTIVE'; pendingSince?: Date }) {
        const now = new Date();
        await fixtureClient.programParticipant.upsert({
            where: { programId_personId: { programId, personId: selfId } },
            update: {
                status: fields.status ?? 'PENDING',
                isPaymentPlanRequested: fields.req,
                inventoryHeldAt: fields.held ? now : null,
                paymentPlanDeniedAt: fields.den ? now : null,
                feeHelpRequest: feeHelpFromFlags({ status: fields.status ?? 'PENDING', req: fields.req, den: fields.den }, 'NONE'),
                pendingSince: fields.pendingSince ?? now,
                shopifyOrderId: null,
                seatTakenWithoutSaleAt: null,
                endedAt: null,
            },
            create: {
                programId, personId: selfId,
                status: fields.status ?? 'PENDING',
                isPaymentPlanRequested: fields.req,
                inventoryHeldAt: fields.held ? now : null,
                paymentPlanDeniedAt: fields.den ? now : null,
                feeHelpRequest: feeHelpFromFlags({ status: fields.status ?? 'PENDING', req: fields.req, den: fields.den }, 'NONE'),
                pendingSince: fields.pendingSince ?? now,
            },
        });
    }

    async function assertState(expected: EnrollmentStateName) {
        const dbRow = await prisma.programParticipant.findUniqueOrThrow({
            where: { programId_personId: { programId, personId: selfId } },
        });
        const r = toRow(dbRow);
        expect(classify(r)).toBe(expected);
        expect(validate(r)).toBeNull();
    }

    async function assertGone() {
        const row = await prisma.programParticipant.findUnique({
            where: { programId_personId: { programId, personId: selfId } },
        });
        expect(row).toBeNull(); // ∅
    }

    const reqReq = (kind?: string) => new Request(`http://localhost/api/programs/${programId}/request-payment-plan`, {
        method: 'POST', headers: { cookie: 'session=test' }, body: JSON.stringify({ personId: selfId, kind }),
    }) as unknown as import('next/server').NextRequest;
    const params = () => ({ params: Promise.resolve({ id: String(programId) }) });
    const financeReq = (url: string) => new Request(url, {
        method: 'POST', headers: { cookie: 'session=test' }, body: JSON.stringify({ programId, personId: selfId }),
    }) as unknown as import('next/server').NextRequest;

    it('T3 apply (−1 ok): PENDING_UNPAID → PENDING_HELD', async () => {
        const prev = process.env.CHECKIN_ENV;
        process.env.CHECKIN_ENV = 'local'; // arms the Shopify mock → the −1 "succeeds"
        try {
            await seed({ req: false, held: false, den: false }); // PENDING_UNPAID
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(reqReq(), params());
            expect(res.status).toBe(200);
            await assertState('PENDING_HELD');
        } finally {
            process.env.CHECKIN_ENV = prev;
        }
    });

    it('T3f apply (−1 FAILS): PENDING_UNPAID → PENDING_HOLD_FAILED', async () => {
        const prev = process.env.CHECKIN_ENV;
        delete process.env.CHECKIN_ENV;
        // Only a −1 the stock writer could not even record leaves the request without a hold.
        jest.mocked(shopify.changeProgramStockWith).mockRejectedValueOnce(new shopify.StockNotRecordedError('stock carry could not be written'));
        try {
            await seed({ req: false, held: false, den: false }); // PENDING_UNPAID
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(reqReq('PAYMENT_PLAN'), params());
            expect(res.status).toBe(200);
            expect((await res.json()).warning).toMatch(/board/i);
            await assertState('PENDING_HOLD_FAILED');
            // The stated kind survives the failed hold.
            const row = await prisma.programParticipant.findUniqueOrThrow({ where: { programId_personId: { programId, personId: selfId } } });
            expect(row.scholarshipRequestKind).toBe('PAYMENT_PLAN');
        } finally {
            if (prev !== undefined) process.env.CHECKIN_ENV = prev;
        }
    });

    it('a request on a denied place is refused and the row stays PENDING_HELD_DENIED', async () => {
        await seed({ req: false, held: true, den: true }); // PENDING_HELD_DENIED
        mockSession.mockResolvedValue({ user: { id: selfId } });
        const res = await RequestPost(reqReq('SCHOLARSHIP'), params());
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/was not approved/);
        expect(shopify.changeProgramStockWith).not.toHaveBeenCalled();
        await assertState('PENDING_HELD_DENIED');
    });

    it('T4 activate (payment) from PENDING_HELD_DENIED → ACTIVE: a denied family can still pay', async () => {
        await seed({ req: false, held: true, den: true }); // PENDING_HELD_DENIED
        const { activatedCount, releasedHoldCount } = await activateProgramEnrollment({
            programId, personIds: [selfId], shopifyOrderId: 'order-oracle-denied',
        });
        expect(activatedCount).toBe(1);
        expect(releasedHoldCount).toBe(1);
        await assertState('ACTIVE');
    });

    it('T3m manual-hold: PENDING_HOLD_FAILED → PENDING_HELD', async () => {
        await seed({ req: true, held: false, den: false }); // PENDING_HOLD_FAILED
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        const res = await ManualHoldPost(financeReq('http://localhost/api/finance-ops/payment-plans/manual-hold'));
        expect(res.status).toBe(200);
        await assertState('PENDING_HELD');
    });

    it('T4 activate (payment) from PENDING_HELD → ACTIVE, hold released', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD
        const { activatedCount, releasedHoldCount } = await activateProgramEnrollment({
            programId, personIds: [selfId], shopifyOrderId: 'order-oracle-1',
        });
        expect(activatedCount).toBe(1);
        expect(releasedHoldCount).toBe(1);
        await assertState('ACTIVE');
    });

    it('T4 activate (payment) from PENDING_UNPAID → ACTIVE, no hold to release', async () => {
        await seed({ req: false, held: false, den: false }); // PENDING_UNPAID
        const { activatedCount, releasedHoldCount } = await activateProgramEnrollment({
            programId, personIds: [selfId], shopifyOrderId: 'order-oracle-2',
        });
        expect(activatedCount).toBe(1);
        expect(releasedHoldCount).toBe(0);
        await assertState('ACTIVE');
    });

    it('T5 approve: PENDING_HELD → ACTIVE (hold consumed, not released)', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        const res = await PlansPost(financeReq('http://localhost/api/finance-ops/payment-plans'));
        expect(res.status).toBe(200);
        await assertState('ACTIVE');
    });

    it('T6 deny: PENDING_HELD → PENDING_HELD_DENIED', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        const res = await RefusePost(financeReq('http://localhost/api/finance-ops/payment-plans/refuse'));
        expect(res.status).toBe(200);
        await assertState('PENDING_HELD_DENIED');
    });

    it('T6f deny with no hold: PENDING_HOLD_FAILED → PENDING_DENIED, once, and a second request is refused', async () => {
        await seed({ req: true, held: false, den: false }); // PENDING_HOLD_FAILED
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        const res = await RefusePost(financeReq('http://localhost/api/finance-ops/payment-plans/refuse'));
        expect(res.status).toBe(200);
        await assertState('PENDING_DENIED');

        const again = await RefusePost(financeReq('http://localhost/api/finance-ops/payment-plans/refuse'));
        expect(again.status).toBe(409);
        await assertState('PENDING_DENIED');

        mockSession.mockResolvedValue({ user: { id: selfId } });
        const resent = await RequestPost(reqReq('SCHOLARSHIP'), params());
        expect(resent.status).toBe(409);
        expect(shopify.changeProgramStockWith).not.toHaveBeenCalled();
        await assertState('PENDING_DENIED');
    });

    it('T4 activate (payment) from PENDING_DENIED → ACTIVE, no hold to release', async () => {
        await seed({ req: true, held: false, den: false }); // PENDING_HOLD_FAILED
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        expect((await RefusePost(financeReq('http://localhost/api/finance-ops/payment-plans/refuse'))).status).toBe(200);
        const { activatedCount, releasedHoldCount } = await activateProgramEnrollment({
            programId, personIds: [selfId], shopifyOrderId: 'order-oracle-denied-unheld',
        });
        expect(activatedCount).toBe(1);
        expect(releasedHoldCount).toBe(0);
        await assertState('ACTIVE');
    });

    // T7/T9 all funnel through the one shared exit (deleteAndReleaseHold);
    // their end-state is ∅ (row deleted), with +1 iff the row still held.
    it('T7 remove(unpaid): PENDING_UNPAID → ∅ (no hold, no +1)', async () => {
        await seed({ req: false, held: false, den: false }); // PENDING_UNPAID
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        const { released } = await deleteAndReleaseHold(programId, selfId, program);
        expect(released).toBe(false);
        await assertGone();
    });

    it('T9 withdraw: PENDING_HELD → ∅ (held → +1)', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        const { released } = await deleteAndReleaseHold(programId, selfId, program);
        expect(released).toBe(true);
        await assertGone();
    });

    const stampOf = async () =>
        (await prisma.programParticipant.findUniqueOrThrow({ where: { programId_personId: { programId, personId: selfId } } })).seatTakenWithoutSaleAt;

    it('T5 then T11: an approved held seat is recorded, and withdrawal returns it (+1)', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        expect((await PlansPost(financeReq('http://localhost/api/finance-ops/payment-plans'))).status).toBe(200);
        expect(await stampOf()).not.toBeNull();
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        expect((await deleteAndReleaseHold(programId, selfId, program)).released).toBe(true);
        await assertGone();
    });

    it('T11 after approving a request whose hold failed: nothing recorded, nothing returned', async () => {
        await seed({ req: true, held: false, den: false }); // PENDING_HOLD_FAILED
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        expect((await PlansPost(financeReq('http://localhost/api/finance-ops/payment-plans'))).status).toBe(200);
        await assertState('ACTIVE');
        expect(await stampOf()).toBeNull();
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        expect((await deleteAndReleaseHold(programId, selfId, program)).released).toBe(false);
        await assertGone();
    });

    it('T11 on an ACTIVE place with no record (paid, or enrolled while free) returns nothing', async () => {
        await seed({ req: false, held: false, den: false, status: 'ACTIVE' });
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        expect((await deleteAndReleaseHold(programId, selfId, program)).released).toBe(false);
        await assertGone();
    });

    // T12/T13: a withdrawal keeps the row as WITHDRAWN; the status flip is the
    // exactly-once boundary that delete() is for T9/T11.
    it('T12 withdraw: ACTIVE → WITHDRAWN with endedAt; a paid place returns nothing; a second call no-ops', async () => {
        await seed({ req: false, held: false, den: false, status: 'ACTIVE' });
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        const exit = await withdrawParticipant(programId, selfId, program);
        expect(exit?.released).toBe(false);
        expect(exit?.enrollment.endedAt).not.toBeNull();
        await assertState('WITHDRAWN');
        expect(await withdrawParticipant(programId, selfId, program)).toBeNull();
    });

    it('T12 on an approved held seat returns it (+1)', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        expect((await PlansPost(financeReq('http://localhost/api/finance-ops/payment-plans'))).status).toBe(200);
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        expect((await withdrawParticipant(programId, selfId, program))?.released).toBe(true);
        await assertState('WITHDRAWN');
    });

    it('T13 withdraw(held): PENDING_HELD → WITHDRAWN, the hold released by exactly one of two concurrent callers', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        const exits = await Promise.all([withdrawParticipant(programId, selfId, program), withdrawParticipant(programId, selfId, program)]);
        const winners = exits.filter((e) => e !== null);
        expect(winners).toHaveLength(1);
        expect(winners[0]?.released).toBe(true);
        await assertState('WITHDRAWN');
    });

    it('T14 re-enroll(paid): WITHDRAWN → PENDING_UNPAID reactivates the row and clears the last stint', async () => {
        await seed({ req: false, held: false, den: false, status: 'ACTIVE' });
        await fixtureClient.programParticipant.update({
            where: { programId_personId: { programId, personId: selfId } },
            data: { shopifyOrderId: 'order-old-stint' },
        });
        await spendFixtureSeat(programId, selfId, 'order-old-stint');
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        await withdrawParticipant(programId, selfId, program);
        // Priced and on sale, so a self-enrolment owes a payment.
        await prisma.program.update({ where: { id: programId }, data: { nonOrgMemberPriceCents: 1000, offSaleAt: new Date('2099-01-01') } });
        try {
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await EnrollPost(new Request(`http://localhost/api/programs/${programId}/participants`, {
                method: 'POST', headers: { cookie: 'session=test' }, body: JSON.stringify({ personId: selfId }),
            }) as unknown as import('next/server').NextRequest, params());
            expect(res.status).toBe(200);
            await assertState('PENDING_UNPAID');
            const row = await prisma.programParticipant.findUniqueOrThrow({ where: { programId_personId: { programId, personId: selfId } } });
            expect(row).toMatchObject({ endedAt: null, shopifyOrderId: null });
            expect(row.pendingSince?.getTime()).toBeGreaterThan(Date.now() - 60_000);
        } finally {
            await prisma.program.update({ where: { id: programId }, data: { nonOrgMemberPriceCents: null, offSaleAt: null } });
        }
    });

    it('T13 withdraw(unpaid): PENDING_UNPAID → WITHDRAWN, nothing held, no +1', async () => {
        await seed({ req: false, held: false, den: false });
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        expect((await withdrawParticipant(programId, selfId, program))?.released).toBe(false);
        await assertState('WITHDRAWN');
    });

    it('T15 re-enroll(comp): WITHDRAWN → ACTIVE reactivates the row and clears the last stint', async () => {
        await seed({ req: false, held: false, den: false, status: 'ACTIVE' });
        await fixtureClient.programParticipant.update({
            where: { programId_personId: { programId, personId: selfId } },
            data: { shopifyOrderId: 'order-old-stint', wasOrgMemberAtApproval: true },
        });
        await spendFixtureSeat(programId, selfId, 'order-old-stint');
        const program = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
        await withdrawParticipant(programId, selfId, program);
        mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
        const res = await EnrollPost(new Request(`http://localhost/api/programs/${programId}/participants`, {
            method: 'POST', headers: { cookie: 'session=test' }, body: JSON.stringify({ personId: selfId, override: true }),
        }) as unknown as import('next/server').NextRequest, params());
        expect(res.status).toBe(200);
        await assertState('ACTIVE');
        const row = await prisma.programParticipant.findUniqueOrThrow({ where: { programId_personId: { programId, personId: selfId } } });
        expect(row).toMatchObject({ endedAt: null, shopifyOrderId: null, wasOrgMemberAtApproval: null, isPaymentPlanRequested: false, paymentPlanDeniedAt: null });
    });

    it('an activation that leaves its hold behind is refused by the database', async () => {
        await seed({ req: true, held: true, den: false }); // PENDING_HELD, seat held
        await expect(fixtureClient.programParticipant.updateMany({
            where: { programId, personId: selfId, status: 'PENDING' },
            data: { status: 'ACTIVE', feeHelpRequest: 'NONE', pendingSince: null, shopifyOrderId: 'order-crash' },
        })).rejects.toThrow(/participant_hold_needs_fee_help/);
        await assertState('PENDING_HELD');
    });

    it('the feeHelpRequest backfill maps every old-flag shape as its CASE says, from any prior value', async () => {
        const bools = [false, true];
        const shapes = (['PENDING', 'ACTIVE', 'WITHDRAWN', 'RESERVED'] as const).flatMap((status) =>
            bools.flatMap((held) => bools.flatMap((req) => bools.flatMap((den) =>
                (['NONE', 'OPEN', 'DENIED'] as const).map((prior) => ({ status, held, req, den, prior }))))));
        // A temporary table of the same name, without the constraints, holds the shapes they refuse.
        const got = await fixtureClient.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('CREATE TEMP TABLE "ProgramParticipant" (LIKE "ProgramParticipant" INCLUDING DEFAULTS) ON COMMIT DROP');
            for (const [n, { status, held, req, den, prior }] of shapes.entries()) {
                await tx.$executeRawUnsafe(
                    `INSERT INTO "ProgramParticipant" ("programId", "personId", "status", "isPaymentPlanRequested", "inventoryHeldAt", "paymentPlanDeniedAt", "feeHelpRequest")
                     VALUES ($1, 1, $2::text::"ProgramParticipantStatus", $3, CASE WHEN $4 THEN now() END, CASE WHEN $5 THEN now() END, $6::text::"FeeHelpRequest")`,
                    n, status, req, held, den, prior,
                );
            }
            await tx.$executeRawUnsafe(backfillSql());
            return tx.$queryRawUnsafe<{ feeHelpRequest: FeeHelpRequest }[]>('SELECT "feeHelpRequest"::text AS "feeHelpRequest" FROM "ProgramParticipant" ORDER BY "programId"');
        });
        expect(got).toHaveLength(96);
        expect(got.map((r, n) => ({ ...shapes[n], after: r.feeHelpRequest })))
            .toEqual(shapes.map((shape) => ({ ...shape, after: feeHelpFromFlags(shape, shape.prior) })));
    });
});
