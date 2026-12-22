/**
 * @jest-environment node
 */
/**
 * POST /api/outreach/send when two creates overlap or the database fails. The snapshot and
 * the one-in-flight check are covered by ledger.integration.test.ts.
 */
import { POST } from '../route';
import prisma from '@/lib/prisma';
import { computeRecipientSnapshot } from '@/lib/outreach/recipients';

jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown) => unknown) => (req: Request) => handler(req, { type: 'session', user: { id: 4 } }),
}));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { $transaction: jest.fn() } }));
jest.mock('@/lib/outreach/render', () => ({
    ...jest.requireActual('@/lib/outreach/render'),
    resolveBoundary: jest.fn(async () => new Date(Date.UTC(2027, 7, 1))),
}));
jest.mock('@/lib/outreach/recipients', () => ({ computeRecipientSnapshot: jest.fn(async () => ({ items: [], leadsWithoutEmail: 0 })) }));

const transaction = prisma.$transaction as unknown as jest.Mock;
const send = (body: string) => (POST as unknown as (req: Request) => Promise<Response>)(new Request('http://localhost/api/outreach/send', { method: 'POST', body }));

beforeEach(() => jest.clearAllMocks());

it('runs the in-flight check and the create in one serializable transaction, and answers 409 to the create that loses', async () => {
    transaction.mockRejectedValueOnce(Object.assign(new Error('write conflict'), { code: 'P2034' }));
    const res = await send(JSON.stringify({ emailType: 'opening' }));
    expect(res.status).toBe(409);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
});

it('does not report any other database failure as a send already in progress', async () => {
    transaction.mockRejectedValueOnce(new Error('database down'));
    await expect(send(JSON.stringify({ emailType: 'opening' }))).rejects.toThrow('database down');
});

it('refuses a body that is not JSON and creates nothing', async () => {
    const res = await send('{');
    expect(res.status).toBe(400);
    expect(computeRecipientSnapshot).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
});
