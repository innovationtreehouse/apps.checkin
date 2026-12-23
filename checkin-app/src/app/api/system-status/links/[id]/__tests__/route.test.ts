/**
 * @jest-environment node
 *
 * PATCH /api/system-status/links/[id]: a success carries the updated record
 * under `data`, and a failure carries specific text under `error` with a
 * non-2xx status. withAuth is a passthrough so the handler runs directly.
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown, ctx: unknown) => unknown) =>
        (req: Request, auth: unknown, ctx: unknown) => handler(req, auth, ctx),
}));
jest.mock('@/lib/logger', () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { integrationErrorLog: { update: jest.fn() } },
}));

import { PATCH } from '../route';
import prisma from '@/lib/prisma';
import { logger, logBackendError } from '@/lib/logger';

const update = prisma.integrationErrorLog.update as jest.Mock;

beforeEach(() => {
    update.mockReset();
    (logger.error as jest.Mock).mockClear();
    (logBackendError as jest.Mock).mockClear();
});

function call(id: string, body: unknown = { resolved: true }) {
    const req = new Request(`http://localhost/api/system-status/links/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
    });
    const auth = { type: 'session', user: { id: 1, isSysadmin: true } };
    const invoke = PATCH as unknown as (r: Request, a: unknown, c: unknown) => Promise<Response>;
    return invoke(req, auth, { params: Promise.resolve({ id }) });
}

it('returns the updated record under data, not error', async () => {
    const record = { id: 3, source: 'Shopify', resolvedAt: '2026-11-29T12:00:00.000Z' };
    update.mockResolvedValue(record);

    const res = await call('3');

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ data: record });
    expect(json).not.toHaveProperty('error');
    expect(update).toHaveBeenCalledWith({ where: { id: 3 }, data: { resolvedAt: expect.any(Date) } });
});

it('clears resolvedAt when resolved is false', async () => {
    update.mockResolvedValue({ id: 3, resolvedAt: null });

    await call('3', { resolved: false });

    expect(update).toHaveBeenCalledWith({ where: { id: 3 }, data: { resolvedAt: null } });
});

it('refuses a non-numeric id with 400', async () => {
    const res = await call('abc');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid id' });
    expect(update).not.toHaveBeenCalled();
});

it('answers 404 with specific text when the record is gone', async () => {
    update.mockRejectedValue({ code: 'P2025' });

    const res = await call('3');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'That integration error no longer exists. Reload the page.' });
});

it('answers 500 with specific text when the update fails', async () => {
    update.mockRejectedValue(new Error('connection reset'));

    const res = await call('3');

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Couldn't update the integration error. Try again." });
    expect(logger.error).toHaveBeenCalled();
    expect(logBackendError).toHaveBeenCalledWith(new Error('connection reset'), 'PATCH /api/system-status/links/[id]');
});
