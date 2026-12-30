/**
 * @jest-environment node
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { runSaleSweep } from '@/lib/programs/saleSweep';
import { deleteAndReleaseHold } from '@/lib/program/capacity';
import { reportShopifyFailure } from '@/lib/shopify/client';
import { ensurePlaceNotice } from '@/lib/shopify/products';
import { setProgramProductOffSale, adjustProgramInventory } from '@/lib/shopify/stock';
import { deliverOutbox } from '@/lib/emailOutbox';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { fixtureProgramName } from '@/test-helpers/programName';
import { createFixtureLeader, deleteFixtureLeader } from '@/test-helpers/programLeader';

jest.mock('@/lib/shopify/stock', () => ({
    setProgramProductOffSale: jest.fn().mockResolvedValue(true),
    adjustProgramInventory: jest.fn().mockResolvedValue(true),
    changeProgramStockWith: jest.fn((...a: unknown[]) => jest.requireActual('@/test-helpers/stockWith').forwardStockWith(...a)),
}));
jest.mock('@/lib/shopify/products', () => ({ ensurePlaceNotice: jest.fn().mockResolvedValue(0) }));
jest.mock('@/lib/shopify/client', () => ({
    reportShopifyFailure: jest.fn().mockResolvedValue(undefined),
}));
// The outbox row is written for real, in the sweep's transaction; only the send after commit is stubbed.
jest.mock('@/lib/emailOutbox', () => ({ ...jest.requireActual('@/lib/emailOutbox'), deliverOutbox: jest.fn().mockResolvedValue(undefined) }));

const TAG = 'Sale Sweep Test';
const HH = 'Sale Sweep Test HH';
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-10-12T09:15:00Z');
const day = (s: string) => new Date(`${s}T00:00:00Z`);

const offSale = jest.mocked(setProgramProductOffSale);
const adjust = jest.mocked(adjustProgramInventory);
const report = jest.mocked(reportShopifyFailure);
const deliver = jest.mocked(deliverOutbox);
const BOARD_LIST = 'board-sale-sweep-test@example.com';
const unpaidClaimEmails = () => prisma.emailOutbox.findMany({ where: { templateKey: 'board.unpaidClaims', html: { contains: TAG } }, orderBy: { id: 'asc' } });

async function mkProgram(name: string, data: Partial<{ startAt: Date; offSaleAt: Date | null; phase: 'UPCOMING' | 'FINISHED'; saleEndedAt: Date; claimantShopifyVariantId: string; claimantShopifyProductId: string }>) {
    return prisma.program.create({
        data: {
            leadMentorId: programLeaderId,
            appliesToYear: 2026,
            ...fixtureProgramName(`${TAG} ${name}`),
            startAt: data.startAt ?? day('2026-11-01'),
            endAt: day('2026-12-31'),
            offSaleAt: data.offSaleAt ?? null,
            phase: data.phase ?? 'UPCOMING',
            enrollmentStatus: 'OPEN',
            shopifyProductId: `prod-${name}`,
            shopifyVariantId: `var-${name}`,
            saleEndedAt: data.saleEndedAt ?? null,
            claimantShopifyVariantId: data.claimantShopifyVariantId ?? null,
            claimantShopifyProductId: data.claimantShopifyProductId ?? null,
        },
    });
}

async function cleanup() {
    await prisma.emailOutbox.deleteMany({ where: { templateKey: 'board.unpaidClaims', html: { contains: TAG } } });
    const programs = await prisma.program.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } });
    await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: programs.map((p) => p.id) } } });
    await prisma.program.deleteMany({ where: { name: { startsWith: TAG } } });
    await prisma.person.deleteMany({ where: { email: { contains: 'sale-sweep-test' } } });
    await prisma.household.deleteMany({ where: { name: HH } });
}

let programLeaderId: number;
beforeAll(async () => { programLeaderId = await createFixtureLeader(fixtureClient, 'Sale Sweep Leader'); });
afterAll(() => deleteFixtureLeader(fixtureClient, programLeaderId));

describe('program sale sweep', () => {
    let restoreSettings: () => Promise<void> = async () => {};
    beforeAll(async () => {
        restoreSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({ where: { id: 1 }, update: { boardEmailAddress: BOARD_LIST }, create: { id: 1, boardEmailAddress: BOARD_LIST } });
    });
    beforeEach(async () => {
        await cleanup();
        jest.clearAllMocks();
    });
    afterAll(async () => {
        await cleanup();
        await restoreSettings();
    });

    it('ends due sales once and closes enrollment; leaves future and finished programs alone', async () => {
        const due = await mkProgram('due', { startAt: day('2026-10-12') });
        const early = await mkProgram('early', { startAt: day('2026-11-01'), offSaleAt: day('2026-10-05') });
        const future = await mkProgram('future', { startAt: day('2026-10-01'), offSaleAt: day('2026-10-20') });
        const finished = await mkProgram('finished', { startAt: day('2026-01-01'), phase: 'FINISHED' });

        await runSaleSweep(NOW);

        const after = await prisma.program.findMany({ where: { id: { in: [due.id, early.id, future.id, finished.id] } } });
        const byId = new Map(after.map((p) => [p.id, p]));
        for (const p of [due, early]) {
            expect(byId.get(p.id)!.saleEndedAt).toEqual(NOW);
            expect(byId.get(p.id)!.enrollmentStatus).toBe('CLOSED');
        }
        for (const p of [future, finished]) {
            expect(byId.get(p.id)!.saleEndedAt).toBeNull();
            expect(byId.get(p.id)!.enrollmentStatus).toBe('OPEN');
        }
        const later = new Date(NOW.getTime() + DAY_MS);
        await runSaleSweep(later);
        expect((await prisma.program.findUniqueOrThrow({ where: { id: due.id } })).saleEndedAt).toEqual(NOW);
    });

    it('hides both products of a program made free, and not those of one priced but not yet synced', async () => {
        const free = await mkProgram('madefree', { claimantShopifyProductId: 'claim-madefree' });
        const priced = await mkProgram('repriced', { claimantShopifyProductId: 'claim-repriced' });
        await prisma.program.updateMany({ where: { id: { in: [free.id, priced.id] } }, data: { shopifyVariantId: null } });
        await prisma.program.update({ where: { id: priced.id }, data: { nonOrgMemberPriceCents: 5000 } });

        await runSaleSweep(NOW);

        expect(await prisma.program.findUniqueOrThrow({ where: { id: free.id } })).toMatchObject({ productHiddenAt: NOW, claimantProductHiddenAt: NOW });
        expect(await prisma.program.findUniqueOrThrow({ where: { id: priced.id } })).toMatchObject({ productHiddenAt: null, claimantProductHiddenAt: null });
    });

    it('asks for the place notice on both products of paid unfinished programs only', async () => {
        const paid = await mkProgram('noticepaid', { claimantShopifyProductId: 'claim-noticepaid' });
        const memberPriced = await mkProgram('noticemember', {});
        const finished = await mkProgram('noticefinished', { phase: 'FINISHED' });
        await mkProgram('noticefree', { claimantShopifyProductId: 'claim-noticefree' });
        await prisma.program.updateMany({ where: { id: { in: [paid.id, finished.id] } }, data: { nonOrgMemberPriceCents: 5000 } });
        await prisma.program.update({ where: { id: memberPriced.id }, data: { orgMemberPriceCents: 4000 } });
        jest.mocked(ensurePlaceNotice).mockResolvedValueOnce(3);

        expect(await runSaleSweep(NOW)).toMatchObject({ noticesWritten: 3 });

        const asked = jest.mocked(ensurePlaceNotice).mock.calls[0][0].filter((id) => id.includes('notice'));
        expect(asked.sort()).toEqual(['claim-noticepaid', 'prod-noticemember', 'prod-noticepaid']);
    });

    // The DB may hold other (seeded) programs whose sale is also due; look only at ours.
    const oursHidden = () => offSale.mock.calls.map(([p]) => p.shopifyProductId).filter((id) => id?.startsWith('prod-'));
    const oursReported = () => report.mock.calls.map(([, , ctx]) => ctx.shopifyProductId).filter((id) => typeof id === 'string' && id.startsWith('prod-'));

    it('hides the public product of an ended sale that has a reserved-seat product, once', async () => {
        await mkProgram('hide', { startAt: day('2026-10-12'), claimantShopifyVariantId: 'claimant-hide' });
        await runSaleSweep(NOW);
        expect(oursHidden()).toEqual(['prod-hide']);
        expect(oursReported()).toEqual([]);

        offSale.mockClear();
        await runSaleSweep(new Date(NOW.getTime() + DAY_MS));
        expect(oursHidden()).toEqual([]);
    });

    it('retries a failed hide on the next run and stamps productHiddenAt only on success', async () => {
        const program = await mkProgram('retryhide', { startAt: day('2026-10-12'), claimantShopifyVariantId: 'claimant-retry' });
        offSale.mockImplementation(async (p) => p.shopifyProductId !== 'prod-retryhide');
        await runSaleSweep(NOW);
        expect(oursHidden()).toEqual(['prod-retryhide']);
        expect((await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).productHiddenAt).toBeNull();

        offSale.mockReset();
        offSale.mockResolvedValue(true);
        const later = new Date(NOW.getTime() + DAY_MS);
        await runSaleSweep(later);
        expect(oursHidden()).toEqual(['prod-retryhide']);
        expect((await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).productHiddenAt).toEqual(later);
    });

    it('keeps the public product on sale and alerts the admins when there is no reserved-seat product', async () => {
        await mkProgram('noclaimant', { startAt: day('2026-10-12') });
        await runSaleSweep(NOW);
        expect(oursHidden()).toEqual([]);
        expect(oursReported()).toEqual(['prod-noclaimant']);
        const html = report.mock.calls.find(([, , ctx]) => ctx.shopifyProductId === 'prod-noclaimant')![3];
        expect(html).toMatch(/reserved-seat product/);
    });

    describe('an ended program', () => {
        const hiddenNow = () => offSale.mock.calls.map(([p]) => p.shopifyProductId).filter((id) => id?.startsWith('prod-') || id?.startsWith('claimant-prod-'));

        it('takes both store products off sale, once, so nothing is payable', async () => {
            const program = await mkProgram('endedboth', {
                startAt: day('2026-01-01'), phase: 'FINISHED',
                claimantShopifyVariantId: 'claimant-endedboth', claimantShopifyProductId: 'claimant-prod-endedboth',
            });
            await runSaleSweep(NOW);
            expect(hiddenNow().sort()).toEqual(['claimant-prod-endedboth', 'prod-endedboth']);
            const after = await prisma.program.findUniqueOrThrow({ where: { id: program.id } });
            expect(after.productHiddenAt).toEqual(NOW);
            expect(after.claimantProductHiddenAt).toEqual(NOW);

            offSale.mockClear();
            await runSaleSweep(new Date(NOW.getTime() + DAY_MS));
            expect(hiddenNow()).toEqual([]);
        });

        it('takes the public product off sale when there is no reserved-seat product', async () => {
            await mkProgram('endednoclaimant', { startAt: day('2026-01-01'), phase: 'FINISHED' });
            await runSaleSweep(NOW);
            expect(hiddenNow()).toEqual(['prod-endednoclaimant']);
        });

        it('retries a failed reserved-seat hide and stamps it only on success', async () => {
            const program = await mkProgram('endedretry', {
                startAt: day('2026-01-01'), phase: 'FINISHED',
                claimantShopifyVariantId: 'claimant-endedretry', claimantShopifyProductId: 'claimant-prod-endedretry',
            });
            offSale.mockImplementation(async (p) => p.shopifyProductId !== 'claimant-prod-endedretry');
            await runSaleSweep(NOW);
            let after = await prisma.program.findUniqueOrThrow({ where: { id: program.id } });
            expect(after.productHiddenAt).toEqual(NOW);
            expect(after.claimantProductHiddenAt).toBeNull();

            offSale.mockReset();
            offSale.mockResolvedValue(true);
            const later = new Date(NOW.getTime() + DAY_MS);
            await runSaleSweep(later);
            expect(hiddenNow()).toEqual(['claimant-prod-endedretry']);
            after = await prisma.program.findUniqueOrThrow({ where: { id: program.id } });
            expect(after.claimantProductHiddenAt).toEqual(later);
        });
    });

    it('emails the board unpaid claims a week after the sale ended, once per program', async () => {
        const program = await mkProgram('unpaid', { startAt: day('2026-10-01'), saleEndedAt: new Date(NOW.getTime() - 7 * DAY_MS) });
        const recent = await mkProgram('recent', { startAt: day('2026-10-10'), saleEndedAt: new Date(NOW.getTime() - 2 * DAY_MS) });
        const kid = await fixtureClient.person.create({ data: { name: 'Unpaid Kid', email: 'kid-sale-sweep-test@example.com', isHouseholdLead: true, household: { create: { name: HH } } } });
        const paid = await fixtureClient.person.create({ data: { name: 'Paid Kid', email: 'paid-sale-sweep-test@example.com', isHouseholdLead: true, household: { create: { name: HH } } } });
        await fixtureClient.programParticipant.createMany({
            data: [
                { programId: program.id, personId: kid.id, status: 'PENDING' },
                { programId: program.id, personId: paid.id, status: 'ACTIVE' },
                { programId: recent.id, personId: kid.id, status: 'PENDING' },
            ],
        });

        await runSaleSweep(NOW);
        await runSaleSweep(NOW);

        const emails = await unpaidClaimEmails();
        expect(emails).toHaveLength(1);
        expect(emails[0]).toMatchObject({ list: 'board', recipient: BOARD_LIST });
        expect(emails[0].html).toContain(`${TAG} unpaid`);
        expect(emails[0].html).toContain('Unpaid Kid');
        expect(emails[0].html).not.toContain('Paid Kid');
        expect(deliver).toHaveBeenCalledWith([emails[0].id]);
        expect((await prisma.program.findUniqueOrThrow({ where: { id: recent.id } })).unpaidClaimsNotifiedAt).toBeNull();
    });

    describe('unpaid-claims email delivery', () => {
        const LATER = new Date(NOW.getTime() + DAY_MS);

        async function mkUnpaidProgram(name: string) {
            const program = await mkProgram(name, { startAt: day('2026-10-01'), saleEndedAt: new Date(NOW.getTime() - 7 * DAY_MS) });
            const kid = await fixtureClient.person.create({ data: { name: 'Unpaid Kid', email: `${name}-sale-sweep-test@example.com`, isHouseholdLead: true, household: { create: { name: HH } } } });
            await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: kid.id, status: 'PENDING' } });
            return program;
        }
        const stampOf = async (id: number) => (await prisma.program.findUniqueOrThrow({ where: { id } })).unpaidClaimsNotifiedAt;

        it('writes the email with the stamp, and a later sweep never writes it again, whatever its send did', async () => {
            const program = await mkUnpaidProgram('oncesend');
            await runSaleSweep(NOW);
            await prisma.emailOutbox.updateMany({ where: { html: { contains: `${TAG} oncesend` } }, data: { status: 'FAILED', firstFailedAt: NOW } });

            const later = await runSaleSweep(LATER);

            expect(later).toMatchObject({ unpaidNotified: 0 });
            expect(await stampOf(program.id)).toEqual(NOW);
            expect((await unpaidClaimEmails()).filter((e) => e.html.includes(`${TAG} oncesend`))).toHaveLength(1);
        });

        it('writes one email when two sweeps overlap', async () => {
            const program = await mkUnpaidProgram('overlap');
            await Promise.all([runSaleSweep(NOW), runSaleSweep(NOW)]);

            expect((await unpaidClaimEmails()).filter((e) => e.html.includes(`${TAG} overlap`))).toHaveLength(1);
            expect(await stampOf(program.id)).toEqual(NOW);
        });

        it('writes the email failed while the Board list is unset, so it is a stuck item', async () => {
            await prisma.boardSettings.update({ where: { id: 1 }, data: { boardEmailAddress: null } });
            try {
                await mkUnpaidProgram('nolist');
                await runSaleSweep(NOW);
            } finally {
                await prisma.boardSettings.update({ where: { id: 1 }, data: { boardEmailAddress: BOARD_LIST } });
            }
            const [email] = (await unpaidClaimEmails()).filter((e) => e.html.includes(`${TAG} nolist`));
            expect(email).toMatchObject({ status: 'FAILED', recipient: '' });
        });
    });

    it('does not put a withdrawn held seat back on sale after the sale ended', async () => {
        const kid = await fixtureClient.person.create({ data: { name: 'Held Kid', email: 'held-sale-sweep-test@example.com', isHouseholdLead: true, household: { create: { name: HH } } } });
        const ended = await mkProgram('ended', { startAt: day('2020-01-01') });
        const open = await mkProgram('open', { startAt: day('2099-01-01') });
        for (const p of [ended, open]) {
            await fixtureClient.programParticipant.create({
                data: { programId: p.id, personId: kid.id, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', inventoryHeldAt: new Date() },
            });
        }

        const a = await deleteAndReleaseHold(ended.id, kid.id, ended);
        expect(a.released).toBe(true);
        expect(adjust).not.toHaveBeenCalled();

        const b = await deleteAndReleaseHold(open.id, kid.id, open);
        expect(b.released).toBe(true);
        expect(adjust).toHaveBeenCalledWith({ id: open.id, shopifyVariantId: open.shopifyVariantId }, 1, 'hold-release', {});
    });
});
