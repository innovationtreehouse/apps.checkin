/**
 * @jest-environment node
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown, ctx: unknown) => unknown) =>
        (req: Request, auth: unknown, ctx: unknown) => handler(req, auth, ctx),
}));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { $transaction: jest.fn(), tool: { findUnique: jest.fn() } },
}));
jest.mock('@/lib/logger', () => ({ logBackendError: jest.fn() }));
jest.mock('@/lib/auditActor', () => ({ personActor: jest.fn(), recordAudit: jest.fn() }));
jest.mock('@/lib/getKioskCertifications', () => ({ invalidateKioskCertificationsCache: jest.fn() }));

import { POST } from '../route';
import { PATCH } from '../[id]/route';
import prisma from '@/lib/prisma';
import { isToolName, isToolNameTaken, toolNameFields } from '@/lib/shop/toolName';

type Handler = (req: Request, auth: unknown, ctx?: unknown) => Promise<Response>;

const AUTH = { type: 'session', user: { id: 9, isSysadmin: true, isBoardMember: true } };
const nameTaken = Object.assign(new Error('unique'), {
    code: 'P2002',
    meta: { driverAdapterError: { cause: { constraint: { fields: ['"nameKey"'] } } } },
});

const create = (body: unknown) =>
    (POST as unknown as Handler)(new Request('http://localhost/api/shop/tools', { method: 'POST', body: JSON.stringify(body) }), AUTH);
const edit = (body: unknown) =>
    (PATCH as unknown as Handler)(
        new Request('http://localhost/api/shop/tools/4', { method: 'PATCH', body: JSON.stringify(body) }),
        AUTH,
        { params: Promise.resolve({ id: '4' }) },
    );

describe('tool names', () => {
    const transaction = prisma.$transaction as unknown as jest.Mock;

    beforeEach(() => {
        transaction.mockReset().mockRejectedValue(nameTaken);
        (prisma.tool.findUnique as unknown as jest.Mock).mockResolvedValue({ name: 'Table Saw' });
    });

    it.each([[''], ['   '], ['\t\n'], [undefined], [42]])('create refuses the name %p', async (name) => {
        const res = await create({ name });
        expect(res.status).toBe(400);
        expect(transaction).not.toHaveBeenCalled();
    });

    it.each([[''], ['   '], [null], [42]])('rename refuses the name %p', async (name) => {
        const res = await edit({ name });
        expect(res.status).toBe(400);
        expect(transaction).not.toHaveBeenCalled();
    });

    it('create answers 409 naming the tool that holds the name', async () => {
        const res = await create({ name: ' table saw ' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('A tool named "Table Saw" already exists.');
    });

    it('rename answers 409 naming the tool that holds the name', async () => {
        const res = await edit({ name: 'TABLE SAW' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('A tool named "Table Saw" already exists.');
    });

    it.each([
        ['create', () => create({ name: '  Band Saw ' }), 'create'],
        ['rename', () => edit({ name: '  Band Saw ' }), 'update'],
    ] as const)('%s writes the name with its key', async (_label, send, method) => {
        const tx = { tool: { create: jest.fn(), update: jest.fn(), findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 4, name: 'Saw', safetyGuide: null }) } };
        tx.tool[method].mockImplementation(({ data }) => ({ id: 4, ...data }));
        transaction.mockReset().mockImplementation((cb: (t: typeof tx) => unknown) => cb(tx));
        expect((await send()).status).toBe(200);
        expect(tx.tool[method]).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ name: 'Band Saw', nameKey: 'band saw' }) }),
        );
    });

    it('stores the trimmed name with its key', () => {
        expect(toolNameFields('  Table  Saw ')).toEqual({ name: 'Table  Saw', nameKey: 'table  saw' });
    });

    it('reads only a nameKey collision as a taken name', () => {
        expect(isToolNameTaken(nameTaken)).toBe(true);
        expect(isToolNameTaken({ code: 'P2002', meta: { driverAdapterError: { cause: { constraint: { fields: ['"id"'] } } } } })).toBe(false);
        expect(isToolNameTaken(new Error('boom'))).toBe(false);
    });

    it('takes a string with something besides spaces as a name', () => {
        expect(isToolName('Lathe')).toBe(true);
        expect(isToolName('  ')).toBe(false);
    });
});
