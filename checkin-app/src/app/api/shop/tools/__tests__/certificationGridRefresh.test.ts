/**
 * @jest-environment node
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (...args: unknown[]) => unknown) =>
        (...args: unknown[]) => handler(...args),
}));
jest.mock('@/lib/auditActor', () => ({ personActor: jest.fn(), recordAudit: jest.fn() }));

type Tool = { id: number; name: string };
let mockTools: Tool[] = [];
const mockTx = {
    tool: {
        create: async ({ data }: { data: { name: string } }) => {
            const tool = { id: mockTools.length + 1, name: data.name };
            mockTools.push(tool);
            return tool;
        },
        findUniqueOrThrow: async ({ where }: { where: { id: number } }) => mockTools.find((t) => t.id === where.id),
        update: async ({ where, data }: { where: { id: number }; data: { name: string } }) => {
            mockTools = mockTools.map((t) => (t.id === where.id ? { ...t, name: data.name } : t));
            return mockTools.find((t) => t.id === where.id);
        },
    },
};
const mockPerson = { id: 1, email: 'alex@example.com', name: 'Alex Smith', nickname: null, toolStatuses: [] };
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: (cb: (t: typeof mockTx) => unknown) => cb(mockTx),
        visit: { findMany: async () => [{ person: mockPerson }] },
        person: { findMany: async () => [mockPerson] },
        tool: { findMany: async () => [...mockTools] },
    },
}));

import { POST } from '../route';
import { PATCH } from '../[id]/route';
import { getKioskCertifications, invalidateKioskCertificationsCache } from '@/lib/getKioskCertifications';

type Handler = (req: Request, auth: unknown, ctx?: unknown) => Promise<Response>;
const AUTH = { type: 'session', user: { id: 9, isSysadmin: true, isBoardMember: true } };

const send = (handler: unknown, method: string, body: unknown, id = '') =>
    (handler as Handler)(
        new Request(`http://localhost/api/shop/tools/${id}`, { method, body: JSON.stringify(body) }),
        AUTH,
        { params: Promise.resolve({ id }) },
    );

describe.each([true, false])('the certification grid (limitToPresent: %p)', (limitToPresent) => {
    const gridTools = async () => (await getKioskCertifications({ limitToPresent })).tools.map((t) => t.name);

    beforeEach(async () => {
        mockTools = [{ id: 1, name: 'Saw' }];
        invalidateKioskCertificationsCache();
        expect(await gridTools()).toEqual(['Saw']);
    });

    it('names a new tool on the next read after a create', async () => {
        expect((await send(POST, 'POST', { name: 'Lathe' })).status).toBe(200);
        expect(await gridTools()).toEqual(['Saw', 'Lathe']);
    });

    it('names a tool by its new name on the next read after a rename', async () => {
        expect((await send(PATCH, 'PATCH', { name: 'Table Saw' }, '1')).status).toBe(200);
        expect(await gridTools()).toEqual(['Table Saw']);
    });
});
