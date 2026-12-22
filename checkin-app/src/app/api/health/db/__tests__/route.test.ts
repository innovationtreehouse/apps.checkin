/**
 * @jest-environment node
 */
import { GET } from '../route';
import { pingDatabase } from '@/lib/prisma';

jest.mock('@/lib/auth', () => ({ withAuth: (_opts: unknown, handler: () => unknown) => () => handler() }));
jest.mock('@/lib/prisma', () => ({ pingDatabase: jest.fn() }));

it('answers 503 with a retry time, never cached, while the database is asleep', async () => {
    jest.mocked(pingDatabase).mockResolvedValue(false);
    const res = await (GET as unknown as () => Promise<Response>)();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, waking: true });
    expect(res.headers.get('Retry-After')).toBe('5');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
});
