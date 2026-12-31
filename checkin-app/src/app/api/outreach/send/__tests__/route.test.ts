/**
 * @jest-environment node
 */
/**
 * POST /api/outreach/send when two creates overlap or the database fails, and its preview,
 * which writes nothing. The snapshot and the one-in-flight check are covered by
 * ledger.integration.test.ts.
 */
import { POST } from '../route';
import prisma from '@/lib/prisma';
import { computeRecipientSnapshot } from '@/lib/outreach/recipients';
import { BoundaryNotSetError, resolveBoundary } from '@/lib/outreach/render';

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

it('uses a serializable transaction, and answers 409 to the create that loses', async () => {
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

it.each(['null', '[]'])('refuses the body %s and creates nothing', async (body) => {
    const res = await send(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(computeRecipientSnapshot).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
});

it('previews the counts without opening a transaction', async () => {
    (computeRecipientSnapshot as jest.Mock).mockResolvedValueOnce({ items: [{ personId: 1, email: 'lead@example.com' }], leadsWithoutEmail: 2 });
    const res = await send(JSON.stringify({ emailType: 'reminder', preview: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ counts: { queued: 1, leadsWithoutEmail: 2, total: 1 } });
    expect(computeRecipientSnapshot).toHaveBeenCalledWith('reminder');
    expect(transaction).not.toHaveBeenCalled();
});

it('refuses a preview while the year boundary is unset', async () => {
    (resolveBoundary as jest.Mock).mockRejectedValueOnce(new BoundaryNotSetError());
    const res = await send(JSON.stringify({ emailType: 'opening', preview: true }));
    expect(res.status).toBe(400);
    expect(computeRecipientSnapshot).not.toHaveBeenCalled();
});

it.each(['true', 1, null])('refuses preview: %p rather than sending for real', async (preview) => {
    const res = await send(JSON.stringify({ emailType: 'opening', preview }));
    expect(res.status).toBe(400);
    expect(computeRecipientSnapshot).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
});

it('creates the send when preview is false', async () => {
    transaction.mockResolvedValueOnce({ id: 7 });
    const res = await send(JSON.stringify({ emailType: 'opening', preview: false }));
    expect(res.status).toBe(201);
    expect(transaction).toHaveBeenCalledTimes(1);
});
