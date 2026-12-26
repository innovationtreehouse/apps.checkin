/**
 * @jest-environment node
 */
/**
 * A program's price can change until someone holds a place in it. The price
 * save and a claim both go by the Program row's lock, so only one of a claim
 * and a price change that race succeeds. test/racingSuites.js gives this suite
 * two connections, so the two sides meet at the row lock.
 */
import { POST } from '@/app/api/programs/[id]/participants/route';
import prisma from '@/lib/prisma';
import { fixtureClient, type FixtureTx } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { updateProgram } from '@/lib/programs/update';
import { PRICE_JUST_CHANGED } from '@/lib/programs/participantEnrollment';
import { OPENING_NEEDS_FULL_PRICE } from '@/lib/programs/priceEdit';
import { WITH_EMERGENCY_CONTACT } from '@/test-helpers/emergencyContact';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn().mockResolvedValue(true) }));

const TAG = 'price-lock-test';
const board = { id: 0, isSysadmin: false, isBoardMember: true };

/** Waits until another connection is blocked on a lock in this database. */
async function waitForBlockedBackend(tx: FixtureTx) {
    for (let i = 0; i < 100; i++) {
        // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
        await tx.$queryRaw`SELECT pg_stat_clear_snapshot()::text`;
        const [{ blocked }] = await tx.$queryRaw<{ blocked: number }[]>`
            SELECT count(*)::int AS blocked FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (blocked > 0) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('The waiter never blocked on the Program row.');
}

describe('a program price is locked once someone holds a place', () => {
    let prevCheckinEnv: string | undefined;
    let leadId: number;
    let kidId: number;
    let programId: number;

    async function cleanup() {
        const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
        const ids = people.map((p) => p.id);
        await fixtureClient.programParticipant.deleteMany({ where: { program: { name: { contains: TAG } } } });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
        await prisma.person.deleteMany({ where: { id: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: [...new Set(people.map((p) => p.householdId))] } } });
    }

    beforeAll(async () => {
        prevCheckinEnv = process.env.CHECKIN_ENV;
        process.env.CHECKIN_ENV = 'local'; // arms the Shopify mock
        await cleanup();
        const householdId = (await prisma.household.create({ data: { name: `${TAG} household`, ...WITH_EMERGENCY_CONTACT } })).id;
        leadId = (await fixtureClient.person.create({ data: { email: `lead-${TAG}@example.com`, name: 'Lead', householdId, isHouseholdLead: true, isDeclaredAdult: true } })).id;
        kidId = (await fixtureClient.person.create({ data: { email: `kid-${TAG}@example.com`, name: 'Kid', householdId } })).id;
        board.id = (await fixtureClient.person.create({ data: { email: `board-${TAG}@example.com`, name: 'Board', isHouseholdLead: true, household: { create: { name: `${TAG} board household` } } } })).id;
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });
    });

    beforeEach(async () => {
        await fixtureClient.programParticipant.deleteMany({ where: { program: { name: { contains: TAG } } } });
        await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
        programId = (await fixtureClient.program.create({
            data: {
                appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'),
                ...fixtureProgramName(`${TAG} program`), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'),
                leadMentorId: board.id, orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000,
                shopifyProductId: 'dev-mock-product-price-lock', shopifyVariantId: 'dev-mock-variant-price-lock',
            },
        })).id;
    });

    afterAll(async () => {
        await cleanup();
        if (prevCheckinEnv === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = prevCheckinEnv;
    });

    const read = () => prisma.program.findUniqueOrThrow({ where: { id: programId } });
    const kidPlace = () => prisma.programParticipant.findUnique({ where: { programId_personId: { programId, personId: kidId } } });
    // The cookie keeps the local kiosk fallback from taking the request.
    const claim = () => POST(
        new Request(`http://localhost:4000/api/programs/${programId}/participants`, { method: 'POST', headers: { cookie: 'session=test' }, body: JSON.stringify({ personId: kidId }) }) as unknown as import('next/server').NextRequest,
        { params: Promise.resolve({ id: String(programId) }) } as unknown as never,
    );

    /** Hold the Program lock, start `waiter`, run `change` while it waits, then commit. */
    async function underHeldLock<T>(waiter: () => Promise<T>, change: (tx: FixtureTx) => Promise<unknown>): Promise<T> {
        let pending!: Promise<T>;
        await fixtureClient.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Program" WHERE id = ${programId} FOR UPDATE`;
            pending = waiter();
            await waitForBlockedBackend(tx);
            await change(tx);
        }, { timeout: 10_000 });
        return pending;
    }

    const heldPlaces = [
        ['an unpaid claim', { status: 'PENDING' as const }],
        ['an active place', { status: 'ACTIVE' as const }],
        ['a comped place', { status: 'ACTIVE' as const, enrollmentBasis: 'COMP' as const }],
        ['a payment plan', { status: 'PENDING' as const, isPaymentPlanRequested: true, feeHelpRequest: 'OPEN' as const, inventoryHeldAt: new Date() }],
        ['a reserved place', { status: 'RESERVED' as const, pendingSince: null, reservedAt: new Date() }],
    ] as const;

    it.each(heldPlaces)('refuses every price change behind %s, and still saves the rest', async (_label, place) => {
        await fixtureClient.programParticipant.create({ data: { programId, personId: kidId, ...place } });
        const before = await read();

        for (const patch of [{ orgMemberPrice: '45' }, { nonOrgMemberPrice: '55' }, { orgMemberPrice: null, nonOrgMemberPrice: null }]) {
            expect(await updateProgram(before, patch, board)).toMatchObject({ ok: false, refusal: 'conflict', message: expect.stringContaining('1 person already holds a place') });
        }
        expect(await read()).toMatchObject({ orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000, shopifyVariantId: before.shopifyVariantId });

        expect(await updateProgram(before, { orgMemberPrice: '40', nonOrgMemberPrice: '50', minAge: 8 }, board)).toMatchObject({ ok: true });
        expect((await read()).minAge).toBe(8);
    });

    it('refuses to price a free program behind a held place', async () => {
        await prisma.program.update({ where: { id: programId }, data: { orgMemberPriceCents: null, nonOrgMemberPriceCents: null, shopifyVariantId: null, shopifyProductId: null } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: kidId, status: 'ACTIVE' } });
        expect(await updateProgram(await read(), { orgMemberPrice: '40', nonOrgMemberPrice: '50' }, board)).toMatchObject({ ok: false, refusal: 'conflict' });
    });

    it('changes the price once the only person has withdrawn', async () => {
        await fixtureClient.programParticipant.create({ data: { programId, personId: kidId, status: 'WITHDRAWN', pendingSince: null } });
        expect(await updateProgram(await read(), { nonOrgMemberPrice: '55' }, board)).toMatchObject({ ok: true });
        expect((await read()).nonOrgMemberPriceCents).toBe(5500);
    });

    it('audits a price change with the old and new prices and who made it', async () => {
        expect(await updateProgram(await read(), { orgMemberPrice: '45', nonOrgMemberPrice: '55' }, board)).toMatchObject({ ok: true });

        const audits = await prisma.auditLog.findMany({ where: { tableName: 'Program', affectedEntityId: programId } });
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
            actorId: board.id,
            action: 'EDIT',
            oldData: { orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000 },
            newData: { orgMemberPriceCents: 4500, nonOrgMemberPriceCents: 5500 },
        });
    });

    it('refuses a price change that waited on a claim', async () => {
        const before = await read();
        const result = await underHeldLock(
            () => updateProgram(before, { nonOrgMemberPrice: '55' }, board),
            (tx) => tx.programParticipant.create({ data: { programId, personId: kidId, status: 'PENDING' } }),
        );
        expect(result).toMatchObject({ ok: false, refusal: 'conflict' });
        expect((await read()).nonOrgMemberPriceCents).toBe(5000);
    });

    it('refuses a claim that waited on a price change', async () => {
        const res = await underHeldLock(claim, (tx) => tx.program.update({ where: { id: programId }, data: { nonOrgMemberPriceCents: 5500 } }));
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(PRICE_JUST_CHANGED);
        expect(await kidPlace()).toBeNull();
    });

    it('makes a program free by dropping its variants and hiding its product, and Sync to Shopify is offered once it is priced again', async () => {
        expect(await updateProgram(await read(), { orgMemberPrice: '', nonOrgMemberPrice: '' }, board)).toMatchObject({ ok: true });
        expect(await read()).toMatchObject({
            orgMemberPriceCents: null, nonOrgMemberPriceCents: null, shopifyVariantId: null, claimantShopifyVariantId: null,
            shopifyProductId: 'dev-mock-product-price-lock', productHiddenAt: expect.any(Date),
        });
        expect(await updateProgram(await read(), { orgMemberPrice: '40', nonOrgMemberPrice: '50' }, board)).toMatchObject({ ok: true });
        expect(await read()).toMatchObject({ nonOrgMemberPriceCents: 5000, shopifyVariantId: null });
    });

    describe('opening a paid members-only program', () => {
        beforeEach(() => prisma.program.update({ where: { id: programId }, data: { orgMemberOnly: true, nonOrgMemberPriceCents: 4000 } }));

        it('refuses without a full price in the same save', async () => {
            expect(await updateProgram(await read(), { orgMemberOnly: false }, board)).toMatchObject({ ok: false, refusal: 'invalid', message: OPENING_NEEDS_FULL_PRICE });
            expect((await read()).orgMemberOnly).toBe(true);
        });

        it('sets the full price with places held, and the unpaid place keeps the price it was claimed at', async () => {
            await fixtureClient.programParticipant.create({ data: { programId, personId: kidId, status: 'PENDING' } });
            expect(await updateProgram(await read(), { orgMemberOnly: false, nonOrgMemberPrice: '70' }, board)).toMatchObject({ ok: true });
            expect(await read()).toMatchObject({ orgMemberOnly: false, orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 7000 });
            expect((await kidPlace())?.claimedFullPriceCents).toBe(4000);
            expect(await prisma.auditLog.findFirst({ where: { tableName: 'ProgramParticipant', affectedEntityId: kidId, secondaryAffectedEntity: programId } })).toMatchObject({
                actorId: board.id, action: 'EDIT', oldData: { claimedFullPriceCents: null }, newData: { claimedFullPriceCents: 4000 },
            });

            expect(await updateProgram(await read(), { nonOrgMemberPrice: '80' }, board)).toMatchObject({ ok: false, refusal: 'conflict' });
        });

        it('gives a withdrawn person who claims again the current price', async () => {
            await fixtureClient.programParticipant.create({ data: { programId, personId: kidId, status: 'WITHDRAWN', pendingSince: null, claimedFullPriceCents: 4000 } });
            await prisma.program.update({ where: { id: programId }, data: { orgMemberOnly: false, nonOrgMemberPriceCents: 7000 } });
            expect((await claim()).status).toBe(200);
            expect(await kidPlace()).toMatchObject({ status: 'PENDING', claimedFullPriceCents: null });
        });
    });
});
