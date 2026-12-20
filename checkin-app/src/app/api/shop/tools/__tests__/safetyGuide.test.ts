/**
 * @jest-environment node
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (...args: unknown[]) => unknown) =>
        (...args: unknown[]) => handler(...args),
}));
jest.mock('@/lib/auditActor', () => ({ personActor: jest.fn(), recordAudit: jest.fn() }));
jest.mock('@/lib/getKioskCertifications', () => ({ invalidateKioskCertificationsCache: jest.fn() }));
const mockTx = { tool: { create: jest.fn(), update: jest.fn(), findUniqueOrThrow: jest.fn() } };
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { $transaction: (cb: (t: typeof mockTx) => unknown) => cb(mockTx) },
}));

import { POST } from '../route';
import { PATCH } from '../[id]/route';

type Handler = (req: Request, auth: unknown, ctx?: unknown) => Promise<Response>;
const AUTH = { type: 'session', user: { id: 9, isSysadmin: true, isBoardMember: false } };

const post = (safetyGuide: unknown) =>
    (POST as unknown as Handler)(
        new Request('http://localhost/api/shop/tools', { method: 'POST', body: JSON.stringify({ name: 'Saw', safetyGuide }) }),
        AUTH,
    );
const patch = (safetyGuide: unknown) =>
    (PATCH as unknown as Handler)(
        new Request('http://localhost/api/shop/tools/1', { method: 'PATCH', body: JSON.stringify({ safetyGuide }) }),
        AUTH,
        { params: Promise.resolve({ id: '1' }) },
    );

beforeEach(() => {
    mockTx.tool.create.mockReset().mockImplementation(({ data }) => ({ id: 1, ...data }));
    mockTx.tool.update.mockReset().mockImplementation(({ data }) => ({ id: 1, ...data }));
    mockTx.tool.findUniqueOrThrow.mockReset().mockResolvedValue({ id: 1, name: 'Saw', safetyGuide: null });
});

describe.each([
    ['POST', post, () => mockTx.tool.create],
    ['PATCH', patch, () => mockTx.tool.update],
])('%s safety guide', (_verb, send, write) => {
    it.each(['http://wiki.example.org/saw', 'https://drive.example.com/file/d/abc'])('stores %s', async (guide) => {
        expect((await send(guide)).status).toBe(200);
        expect(write()).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ safetyGuide: guide }) }));
    });

    it.each(['', null])('stores no guide for %p', async (guide) => {
        expect((await send(guide)).status).toBe(200);
        expect(write()).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ safetyGuide: null }) }));
    });

    it.each(['read the manual', 'javascript:alert(1)', 'ftp://files.example.com/saw.pdf', '/docs/saw', 42])(
        'refuses %p',
        async (guide) => {
            expect((await send(guide)).status).toBe(400);
            expect(write()).not.toHaveBeenCalled();
        },
    );
});
