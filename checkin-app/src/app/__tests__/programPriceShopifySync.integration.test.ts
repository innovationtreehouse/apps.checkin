/**
 * @jest-environment node
 */
/**
 * PATCH /api/programs/[id] pushes a base-price change to both Shopify variants
 * (public + reserved-seat claimant) and never pushes $0. Real route, real DB,
 * real syncProgramPrice; only the Shopify HTTP calls (global fetch) are mocked.
 */

import { PATCH } from '@/app/api/programs/[id]/route';
import prisma from '@/lib/prisma';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { resetTokenCache } from '@/lib/shopify/client';
import { deliverEmail } from '@/lib/emailTransport';
import { logIntegrationError } from '@/lib/logger';
import { getServerSession } from 'next-auth/next';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));
jest.mock('@/lib/emailTransport', () => ({
    ...jest.requireActual('@/lib/emailTransport'),
    deliverEmail: jest.fn().mockResolvedValue({ outcome: 'sent', messageId: 'test' }),
}));
jest.mock('@/lib/logger', () => ({
    ...jest.requireActual('@/lib/logger'),
    logIntegrationError: jest.fn().mockResolvedValue(undefined),
}));

const TAG = 'Price Shopify Sync Test';
const SYSADMIN_LIST = 'sysadmins-price-shopify-sync-test@example.com';

describe('PATCH /api/programs/[id] — Shopify price sync', () => {
    let adminId: number;
    let leadId: number;
    let fetchMock: jest.Mock;
    const originalFetch = global.fetch;
    const originalEnv = { ...process.env };
    let restoreBoardSettings: () => Promise<void> = async () => {};

    beforeAll(async () => {
        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({ where: { id: 1 }, update: { sysadminEmailAddress: SYSADMIN_LIST }, create: { id: 1, sysadminEmailAddress: SYSADMIN_LIST } });
        const stale = await prisma.person.findMany({ where: { email: { contains: 'price-shopify-sync-test' } }, select: { id: true } });
        const staleIds = stale.map(u => u.id);
        await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: staleIds } } });
        await prisma.person.deleteMany({ where: { id: { in: staleIds } } });

        adminId = (await fixtureClient.person.create({
            data: { email: 'admin-price-shopify-sync-test@example.com', name: 'Admin', isSysadmin: true, isHouseholdLead: true, household: { create: { name: 'Test HH' } } },
        })).id;
        leadId = (await fixtureClient.person.create({
            data: { email: 'lead-price-shopify-sync-test@example.com', name: 'Lead', isDeclaredAdult: true, isHouseholdLead: true, household: { create: { name: 'Test HH' } } },
        })).id;
    });

    afterAll(async () => {
        await restoreBoardSettings();
        global.fetch = originalFetch;
        process.env = originalEnv;
        const ids = [adminId, leadId];
        await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await prisma.person.deleteMany({ where: { id: { in: ids } } });
        await prisma.emailOutbox.deleteMany({ where: { recipient: SYSADMIN_LIST } });
    });

    beforeEach(() => {
        delete process.env.CHECKIN_ENV; // Shopify mock off → the real HTTP path, against fetchMock
        process.env.SHOPIFY_STORE_DOMAIN = 'test.myshopify.com';
        process.env.SHOPIFY_CLIENT_ID = 'test_client_id';
        process.env.SHOPIFY_CLIENT_SECRET = 'test_client_secret';
        resetTokenCache();
        jest.clearAllMocks();
        fetchMock = jest.fn().mockImplementation(async (url: string) => String(url).includes('oauth')
            ? { ok: true, json: async () => ({ access_token: 'test_token', expires_in: 86400 }) }
            : { ok: true, json: async () => ({}) });
        global.fetch = fetchMock;
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
    });

    async function createProgram(suffix: string) {
        return prisma.program.create({
            data: {
                appliesToYear: 2026,
                ...fixtureProgramName(`${TAG} ${suffix}`), leadMentorId: leadId, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'),
                orgMemberPriceCents: 8000, nonOrgMemberPriceCents: 10000,
                shopifyProductId: '501', shopifyVariantId: '601',
                claimantShopifyProductId: '502', claimantShopifyVariantId: '602',
            },
        });
    }

    async function patch(programId: number, body: Record<string, unknown>) {
        const req = new Request(`http://localhost:4000/api/programs/${programId}`, { method: 'PATCH', body: JSON.stringify(body) });
        return PATCH(req as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(programId) }) });
    }

    const variantPuts = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/variants/'));

    it('pushes a changed base price to the public and the claimant variant', async () => {
        const program = await createProgram('changed');

        const res = await patch(program.id, { orgMemberPrice: '80', nonOrgMemberPrice: '125.50' });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toBeUndefined();
        const puts = variantPuts();
        expect(puts.map(([url]) => String(url))).toEqual([
            expect.stringContaining('/variants/601.json'),
            expect.stringContaining('/variants/602.json'),
        ]);
        for (const [, init] of puts) {
            expect(JSON.parse((init as RequestInit).body as string).variant.price).toBe('125.50');
        }
    });

    const productPuts = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/products/'));

    it('takes both store products off sale when the program is made free', async () => {
        const program = await createProgram('made-free');

        const res = await patch(program.id, { orgMemberPrice: '', nonOrgMemberPrice: '' });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toBeUndefined();
        expect(productPuts().map(([url]) => String(url))).toEqual([
            expect.stringContaining('/products/501.json'),
            expect.stringContaining('/products/502.json'),
        ]);
        for (const [, init] of productPuts()) {
            expect(JSON.parse((init as RequestInit).body as string).product.status).toBe('draft');
        }
        expect(variantPuts()).toEqual([]);
        expect(await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).toMatchObject({
            shopifyVariantId: null, claimantShopifyVariantId: null, shopifyProductId: '501', claimantShopifyProductId: '502',
            productHiddenAt: expect.any(Date), claimantProductHiddenAt: expect.any(Date),
        });
    });

    it('saves the program as free but warns, leaving the products unmarked, when Shopify rejects the hide', async () => {
        const program = await createProgram('made-free-rejected');
        fetchMock.mockImplementation(async (url: string) => String(url).includes('oauth')
            ? { ok: true, json: async () => ({ access_token: 'test_token', expires_in: 86400 }) }
            : { ok: false, status: 500, text: async () => 'boom' });

        const res = await patch(program.id, { orgMemberPrice: '', nonOrgMemberPrice: '' });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toContain('may still be selling it');
        expect(await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).toMatchObject({
            orgMemberPriceCents: null, productHiddenAt: null, claimantProductHiddenAt: null,
        });
    });

    it('sends a members-only program\'s new member price to both variants, as its full price', async () => {
        const program = await createProgram('members-only');
        await prisma.program.update({ where: { id: program.id }, data: { orgMemberOnly: true, nonOrgMemberPriceCents: 8000 } });

        const res = await patch(program.id, { orgMemberPrice: '90' });

        expect(res.status).toBe(200);
        expect(variantPuts().map(([, init]) => JSON.parse((init as RequestInit).body as string).variant.price)).toEqual(['90.00', '90.00']);
        expect((await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).nonOrgMemberPriceCents).toBe(9000);
    });

    it('does not touch Shopify when only the member price changes', async () => {
        const program = await createProgram('member-only');

        const res = await patch(program.id, { orgMemberPrice: '70', nonOrgMemberPrice: '100' });

        expect(res.status).toBe(200);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('saves a $0 base but skips Shopify, warns, and alerts the sysadmin list', async () => {
        const program = await createProgram('zero');

        const res = await patch(program.id, { nonOrgMemberPrice: '0' });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toContain('Shopify price is out of date');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'syncProgramPrice', programId: program.id }));
        expect(deliverEmail).toHaveBeenCalledWith(SYSADMIN_LIST, 'Shopify Integration Error', expect.stringContaining('out of date'), expect.anything());
        expect(deliverEmail).not.toHaveBeenCalledWith('admin-price-shopify-sync-test@example.com', expect.anything(), expect.anything(), expect.anything());
        expect(await prisma.emailOutbox.count({ where: { templateKey: 'shopify.error', recipient: SYSADMIN_LIST, status: 'SENT' } })).toBeGreaterThan(0);
        expect((await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).nonOrgMemberPriceCents).toBe(0);
    });

    it('never sends the member price when the full price is cleared', async () => {
        const program = await createProgram('cleared');

        const res = await patch(program.id, { orgMemberPrice: '80', nonOrgMemberPrice: '' });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toContain('Shopify price is out of date');
        expect(variantPuts()).toEqual([]); // no store write at all, so not the $80 member price
        expect(logIntegrationError).toHaveBeenCalledWith('shopify', expect.any(Error), expect.objectContaining({ operation: 'syncProgramPrice', programId: program.id }));
    });

    it('keeps the save and warns when Shopify rejects the update', async () => {
        const program = await createProgram('rejected');
        fetchMock.mockImplementation(async (url: string) => String(url).includes('oauth')
            ? { ok: true, json: async () => ({ access_token: 'test_token', expires_in: 86400 }) }
            : { ok: false, status: 500, text: async () => 'boom' });

        const res = await patch(program.id, { nonOrgMemberPrice: '150' });

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toContain('Shopify price is out of date');
        expect((await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).nonOrgMemberPriceCents).toBe(15000);
    });
});
