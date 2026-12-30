/**
 * @jest-environment node
 */
/**
 * POST /api/webhooks/shopify/reversals passes the refund's restocked lines
 * (restock_type other than no_restock) to raiseReversalByOrderId. The settlement
 * itself is covered by reconcile.integration.test.ts.
 */
import crypto from 'crypto';
import { POST } from '../route';
import { raiseReversalByOrderId } from '@/lib/finance/reconcile/reversals';
import { nudgeProgramStock } from '@/lib/shopify/stock';
import prisma from '@/lib/prisma';
import { logger } from '@/lib/logger';

jest.mock('@/lib/finance/reconcile/reversals', () => ({
    raiseReversalByOrderId: jest.fn().mockResolvedValue(true),
}));
jest.mock('@/lib/shopify/stock', () => ({
    nudgeProgramStock: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { program: { findMany: jest.fn().mockResolvedValue([]) } },
}));
jest.mock('@/lib/shopifyWebhookReceipt', () => ({
    recordShopifyWebhookReceipt: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logIntegrationError: jest.fn(),
}));

const SECRET = 'reversals-test-secret';
const raise = raiseReversalByOrderId as jest.Mock;

function req(topic: string, payload: unknown) {
    const body = JSON.stringify(payload);
    return new Request('http://localhost/api/webhooks/shopify/reversals', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-shopify-topic': topic,
            'x-shopify-hmac-sha256': crypto.createHmac('sha256', SECRET).update(body, 'utf8').digest('base64'),
            'x-forwarded-for': '10.99.98.1',
        },
        body,
    });
}

beforeAll(() => {
    process.env.SHOPIFY_WEBHOOK_SECRET = SECRET;
});
afterAll(() => {
    delete process.env.SHOPIFY_WEBHOOK_SECRET;
});
beforeEach(() => jest.clearAllMocks());

describe('POST /api/webhooks/shopify/reversals — restocked lines', () => {
    it('passes only restocked lines on refunds/create', async () => {
        const res = await POST(req('refunds/create', {
            id: 9001,
            order_id: 555,
            refund_line_items: [
                { quantity: 2, restock_type: 'return', line_item: { variant_id: 111, quantity: 3, properties: [{ name: 'CheckMeIn_Account_ID', value: '7, 8' }] } },
                { quantity: 1, restock_type: 'no_restock', line_item: { variant_id: 222 } },
                { quantity: 1, restock_type: 'cancel', line_item: { variant_id: 333, quantity: 1 } },
                { quantity: 1, restock_type: 'return', line_item: {} },
            ],
        }));
        expect(res.status).toBe(200);
        expect(raise).toHaveBeenCalledWith('555', 'REFUND', [
            { variantId: '111', quantity: 2, lineQuantity: 3, personIds: [7, 8] },
            { variantId: '333', quantity: 1, lineQuantity: 1, personIds: [] },
        ], '9001');
    });

    it('passes no lines for a cancellation', async () => {
        await POST(req('orders/cancelled', { id: 777 }));
        expect(raise).toHaveBeenCalledWith('777', 'CANCELLED', [], null);
        expect(prisma.program.findMany).not.toHaveBeenCalled();
    });

    it('nudges a stock push for a restocked program held at 0 with a shortfall', async () => {
        (prisma.program.findMany as jest.Mock).mockResolvedValueOnce([{ id: 9, shopifyVariantId: '111' }]);
        await POST(req('refunds/create', {
            order_id: 556,
            refund_line_items: [{ quantity: 1, restock_type: 'return', line_item: { variant_id: 111, quantity: 1 } }],
        }));
        expect(prisma.program.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { shopifyVariantId: { in: ['111'] }, shopifyStockCarry: { lt: 0 } },
        }));
        expect(nudgeProgramStock).toHaveBeenCalledWith({ id: 9, shopifyVariantId: '111' });
    });
});

describe('POST /api/webhooks/shopify/reversals — rejected deliveries', () => {
    it('logs a signature mismatch', async () => {
        const request = req('orders/cancelled', { id: 777 });
        request.headers.set('x-shopify-hmac-sha256', 'not-the-signature');

        const res = await POST(request);

        expect(res.status).toBe(401);
        expect(logger.error).toHaveBeenCalledWith('Shopify reversal webhook signature mismatch.');
        expect(raise).not.toHaveBeenCalled();
    });

    it('stays silent on a missing signature', async () => {
        const request = req('orders/cancelled', { id: 777 });
        request.headers.delete('x-shopify-hmac-sha256');

        const res = await POST(request);

        expect(res.status).toBe(401);
        expect(logger.error).not.toHaveBeenCalled();
        expect(raise).not.toHaveBeenCalled();
    });
});

describe('POST /api/webhooks/shopify/reversals — dispute status', () => {
    it('raises nothing for a won dispute', async () => {
        const res = await POST(req('disputes/update', { id: 41, order_id: 555, status: 'won' }));
        expect(res.status).toBe(200);
        expect(raise).not.toHaveBeenCalled();
    });

    it.each(['needs_response', 'under_review', 'lost', 'accepted', 'charge_refunded'])('raises CHARGEBACK for a %s dispute update', async (status) => {
        await POST(req('disputes/update', { id: 41, order_id: 555, status }));
        expect(raise).toHaveBeenCalledWith('555', 'CHARGEBACK', [], null);
    });
});

describe('POST /api/webhooks/shopify/reversals — deliveries that name no reversal', () => {
    it.each([
        ['a topic it does not handle', 'orders/updated', { id: 777, order_id: 555 }],
        ['a refund with no order id', 'refunds/create', { id: 9001 }],
    ])('acknowledges %s and raises nothing', async (_label, topic, payload) => {
        const res = await POST(req(topic, payload));
        expect(res.status).toBe(200);
        expect(raise).not.toHaveBeenCalled();
        expect(nudgeProgramStock).not.toHaveBeenCalled();
    });
});
