/**
 * @jest-environment node
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (...args: unknown[]) => unknown) =>
        (...args: unknown[]) => handler(...args),
}));
jest.mock('@/lib/logger', () => ({ logBackendError: jest.fn() }));
jest.mock('@/lib/auditActor', () => ({ personActor: jest.fn(), recordAudit: jest.fn() }));
jest.mock('@/lib/getKioskCertifications', () => ({ invalidateKioskCertificationsCache: jest.fn() }));
const mockTx = { tool: { update: jest.fn(), findUniqueOrThrow: jest.fn() } };
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { $transaction: (cb: (t: typeof mockTx) => unknown) => cb(mockTx) },
}));

import { PATCH } from '../[id]/route';
import { recordAudit } from '@/lib/auditActor';
import { logBackendError } from '@/lib/logger';
import { TOOL_UNNAMED } from '@/lib/shop/toolName';

type Handler = (req: Request, auth: unknown, ctx?: unknown) => Promise<Response>;
const AUTH = { type: 'session', user: { id: 9, isSysadmin: true, isBoardMember: false } };
const GUIDE = 'https://wiki.example.org/saw';

const edit = (body: unknown) =>
    (PATCH as unknown as Handler)(
        new Request('http://localhost/api/shop/tools/1', { method: 'PATCH', body: JSON.stringify(body) }),
        AUTH,
        { params: Promise.resolve({ id: '1' }) },
    );
const stored = (name: string) =>
    mockTx.tool.findUniqueOrThrow.mockResolvedValue({ id: 1, name, safetyGuide: 'https://old.example.org' });
const auditEntry = () => (recordAudit as jest.Mock).mock.calls[0][2];

beforeEach(() => {
    jest.clearAllMocks();
    mockTx.tool.update.mockImplementation(({ data }) => ({ id: 1, name: 'Saw', safetyGuide: null, ...data }));
    stored('Saw');
});

describe('PATCH /api/shop/tools/[id]', () => {
    it('audits a rename with the old and the new name', async () => {
        expect((await edit({ name: 'Table Saw' })).status).toBe(200);
        expect(auditEntry()).toMatchObject({
            oldData: { name: 'Saw' },
            newData: { name: 'Table Saw' },
        });
        expect(auditEntry().oldData).not.toHaveProperty('safetyGuide');
    });

    it('audits a guide change with the old guide', async () => {
        expect((await edit({ safetyGuide: GUIDE })).status).toBe(200);
        expect(auditEntry()).toMatchObject({
            oldData: { name: 'Saw', safetyGuide: 'https://old.example.org' },
            newData: { safetyGuide: GUIDE },
        });
    });

    it.each(['', '  '])('refuses a guide-only edit on a tool stored with the name %p', async (name) => {
        stored(name);
        const res = await edit({ safetyGuide: GUIDE });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(TOOL_UNNAMED);
        expect(mockTx.tool.update).not.toHaveBeenCalled();
        expect(recordAudit).not.toHaveBeenCalled();
    });

    it('lets a rename fix a tool stored with a blank name', async () => {
        stored('  ');
        expect((await edit({ name: 'Lathe', safetyGuide: GUIDE })).status).toBe(200);
        expect(auditEntry()).toMatchObject({ oldData: { name: '  ' }, newData: { name: 'Lathe' } });
    });

    it('answers 404 for a tool that does not exist and writes nothing', async () => {
        mockTx.tool.findUniqueOrThrow.mockRejectedValue(Object.assign(new Error('No record was found'), { code: 'P2025' }));
        const res = await edit({ name: 'Lathe' });
        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('Tool not found');
        expect(logBackendError).not.toHaveBeenCalled();
        expect(mockTx.tool.update).not.toHaveBeenCalled();
        expect(recordAudit).not.toHaveBeenCalled();
    });

    it('answers 404 for a tool deleted between the read and the update', async () => {
        mockTx.tool.update.mockRejectedValue(Object.assign(new Error('No record was found for an update'), { code: 'P2025' }));
        const res = await edit({ name: 'Lathe' });
        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('Tool not found');
        expect(mockTx.tool.update).toHaveBeenCalledTimes(1);
        expect(logBackendError).not.toHaveBeenCalled();
        expect(recordAudit).not.toHaveBeenCalled();
    });
});
