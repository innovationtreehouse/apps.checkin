/**
 * @jest-environment node
 */
/**
 * Email Templates routes: list the saved rows, save one key after token
 * validation (a blank save removes the row), and send the editor's draft to the
 * caller. Sysadmins and the Board are admitted; operations is refused.
 */
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { sendTemplateTest } from '@/lib/email-templates/send';
import { GET } from '../route';
import { PUT } from '../[key]/route';
import { POST } from '../[key]/test-send/route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email-templates/send', () => ({ sendTemplateTest: jest.fn() }));
// The shared prisma mock has no $transaction; this one runs the callback on itself.
jest.mock('@/lib/prisma', () => {
    const models: Record<string, unknown> = {};
    const client = new Proxy(models, { get: (target, prop: string) => (target[prop] ??= {}) });
    models.$transaction = (fn: (tx: unknown) => unknown) => fn(client);
    models.$executeRaw = jest.fn().mockResolvedValue(0);
    return { __esModule: true, default: client };
});

type Route = (req: Request, ctx: { params: Promise<{ key: string }> }) => Promise<Response>;
const call = (route: unknown, method: string, key: string, body?: unknown) =>
    (route as Route)(
        new Request(`http://localhost:4000/api/settings/templates/${key}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }),
        { params: Promise.resolve({ key }) },
    );
const as = (roles: Record<string, unknown>) =>
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 7, email: 'me@example.org', ...roles } });

const ROW = { key: 'enrollment.confirm', subject: 'Hi {{name}}', body: 'In {{programName}}.', updatedBy: 7, updatedAt: new Date('2026-11-14T12:00:00Z') };

let findMany: jest.Mock;
let upsert: jest.Mock;
let deleteMany: jest.Mock;
let findUnique: jest.Mock;
let audit: jest.Mock;
beforeEach(() => {
    findMany = jest.fn().mockResolvedValue([ROW]);
    upsert = jest.fn().mockResolvedValue(ROW);
    deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    findUnique = jest.fn().mockResolvedValue(null);
    audit = jest.fn().mockResolvedValue({});
    Object.assign(prisma.emailTemplate, { findMany, upsert, deleteMany, findUnique });
    Object.assign(prisma.auditLog, { create: audit });
    jest.mocked(sendTemplateTest).mockReset().mockResolvedValue(true);
});

describe('GET /api/settings/templates', () => {
    it.each([['a sysadmin', { isSysadmin: true }], ['the Board', { isBoardMember: true }]])('lists the saved rows for %s', async (_who, roles) => {
        as(roles);
        const res = await call(GET, 'GET', '');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ templates: [{ ...ROW, updatedAt: '2026-11-14T12:00:00.000Z' }] });
    });

    it.each([['operations', { isOperations: true }], ['finance', { isFinance: true }]])('refuses %s', async (_who, roles) => {
        as(roles);
        expect((await call(GET, 'GET', '')).status).toBe(403);
        expect(findMany).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/templates/[key]', () => {
    it('saves the subject and body with the saver', async () => {
        as({ isBoardMember: true });
        const res = await call(PUT, 'PUT', 'enrollment.confirm', { subject: 'Hi {{name}}', body: 'In {{programName}}.' });
        expect(res.status).toBe(200);
        expect((await res.json()).template).toMatchObject({ key: 'enrollment.confirm', subject: 'Hi {{name}}' });
        const data = { subject: 'Hi {{name}}', body: 'In {{programName}}.', updatedBy: 7 };
        expect(upsert).toHaveBeenCalledWith({ where: { key: 'enrollment.confirm' }, create: { key: 'enrollment.confirm', ...data }, update: data });
    });

    it('removes the row on a blank save and answers null', async () => {
        as({ isSysadmin: true });
        const res = await call(PUT, 'PUT', 'enrollment.confirm', { subject: ' ', body: '' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ template: null });
        expect(deleteMany).toHaveBeenCalledWith({ where: { key: 'enrollment.confirm' } });
        expect(upsert).not.toHaveBeenCalled();
    });

    it('refuses a token the key does not allow, naming the field', async () => {
        as({ isBoardMember: true });
        const res = await call(PUT, 'PUT', 'enrollment.confirm', { subject: 'Hi', body: 'Pay at {{actionLink}}' });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/body uses \{\{actionLink\}\}/);
        expect(upsert).not.toHaveBeenCalled();
    });

    const auditRow = (oldData: unknown, newData: unknown) => ({
        data: { actorId: 7, actorSystem: null, action: 'EDIT', tableName: 'EmailTemplate', affectedEntityId: 0, oldData, newData },
    });
    const DEFAULT = { key: 'enrollment.confirm', subject: null, body: null };

    it('audits a first save against the registry default', async () => {
        as({ isBoardMember: true });
        await call(PUT, 'PUT', 'enrollment.confirm', { subject: 'Hi {{name}}', body: 'In {{programName}}.' });
        expect(audit).toHaveBeenCalledWith(auditRow(DEFAULT, { key: 'enrollment.confirm', subject: 'Hi {{name}}', body: 'In {{programName}}.' }));
        expect(jest.mocked(prisma.$executeRaw).mock.calls[0]).toEqual([expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]), 'enrollment.confirm']);
    });

    it('audits a change with the wording before and after', async () => {
        as({ isSysadmin: true });
        findUnique.mockResolvedValue({ subject: 'Old', body: 'Old body' });
        await call(PUT, 'PUT', 'enrollment.confirm', { subject: 'Old', body: 'New body' });
        expect(audit).toHaveBeenCalledWith(
            auditRow({ key: 'enrollment.confirm', subject: 'Old', body: 'Old body' }, { key: 'enrollment.confirm', subject: 'Old', body: 'New body' }),
        );
    });

    it('audits a revert to the registry default', async () => {
        as({ isBoardMember: true });
        findUnique.mockResolvedValue({ subject: 'Old', body: 'Old body' });
        await call(PUT, 'PUT', 'enrollment.confirm', { subject: '', body: ' ' });
        expect(audit).toHaveBeenCalledWith(auditRow({ key: 'enrollment.confirm', subject: 'Old', body: 'Old body' }, DEFAULT));
    });

    it.each([
        ['the saved wording', { subject: 'Same', body: 'Same body' }, { subject: 'Same', body: 'Same body' }],
        ['a blank save with no override', null, { subject: '', body: '' }],
    ])('writes no audit row when %s is saved unchanged', async (_what, stored, draft) => {
        as({ isBoardMember: true });
        findUnique.mockResolvedValue(stored);
        expect((await call(PUT, 'PUT', 'enrollment.confirm', draft)).status).toBe(200);
        expect(audit).not.toHaveBeenCalled();
    });

    it.each([
        ['a JSON null', null],
        ['a JSON string', 'Hi'],
        ['a missing body', { subject: 'Hi' }],
        ['a non-string subject', { subject: 3, body: 'x' }],
        ['an over-long body', { subject: 'Hi', body: 'x'.repeat(5001) }],
    ])('refuses %s', async (_what, body) => {
        as({ isBoardMember: true });
        expect((await call(PUT, 'PUT', 'enrollment.confirm', body)).status).toBe(400);
        expect(upsert).not.toHaveBeenCalled();
    });

    it.each([
        ['subject', { subject: 'x'.repeat(5001), body: 'Hi' }],
        ['body', { subject: 'Hi', body: 'x'.repeat(5001) }],
    ])('refuses a %s over 5,000 characters, naming the field and saving nothing', async (field, draft) => {
        as({ isBoardMember: true });
        const res = await call(PUT, 'PUT', 'enrollment.confirm', draft);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(`The ${field} must be 5000 characters or fewer`);
        expect(upsert).not.toHaveBeenCalled();
        expect(deleteMany).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });

    it('accepts a subject and a body of exactly 5,000 characters', async () => {
        as({ isBoardMember: true });
        const text = 'x'.repeat(5000);
        expect((await call(PUT, 'PUT', 'enrollment.confirm', { subject: text, body: text })).status).toBe(200);
        expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { subject: text, body: text, updatedBy: 7 } }));
    });

    it('measures the text untrimmed', async () => {
        as({ isBoardMember: true });
        expect((await call(PUT, 'PUT', 'enrollment.confirm', { subject: 'Hi', body: `${'x'.repeat(5000)} ` })).status).toBe(400);
        expect(upsert).not.toHaveBeenCalled();
    });

    it('404s a key the registry does not have', async () => {
        as({ isBoardMember: true });
        expect((await call(PUT, 'PUT', 'no.such', { subject: 'a', body: 'b' })).status).toBe(404);
        expect((await call(PUT, 'PUT', 'constructor', { subject: 'a', body: 'b' })).status).toBe(404);
        expect(upsert).not.toHaveBeenCalled();
    });

    it('refuses operations', async () => {
        as({ isOperations: true });
        expect((await call(PUT, 'PUT', 'enrollment.confirm', { subject: 'a', body: 'b' })).status).toBe(403);
        expect(upsert).not.toHaveBeenCalled();
    });
});

describe('POST /api/settings/templates/[key]/test-send', () => {
    it('sends the draft to the caller and saves nothing', async () => {
        as({ isBoardMember: true });
        const res = await call(POST, 'POST', 'enrollment.confirm', { subject: 'Hi {{name}}', body: 'Draft' });
        expect(res.status).toBe(200);
        expect(sendTemplateTest).toHaveBeenCalledWith('enrollment.confirm', 'me@example.org', { subject: 'Hi {{name}}', body: 'Draft' });
        expect(upsert).not.toHaveBeenCalled();
    });

    it('refuses an unknown token without sending', async () => {
        as({ isSysadmin: true });
        expect((await call(POST, 'POST', 'enrollment.confirm', { subject: '{{oops}}', body: '' })).status).toBe(400);
        expect(sendTemplateTest).not.toHaveBeenCalled();
    });

    it('400s a caller with no email on file', async () => {
        as({ isBoardMember: true, email: null });
        expect((await call(POST, 'POST', 'enrollment.confirm', { subject: 'a', body: 'b' })).status).toBe(400);
        expect(sendTemplateTest).not.toHaveBeenCalled();
    });

    it('says so when the send fails', async () => {
        as({ isBoardMember: true });
        jest.mocked(sendTemplateTest).mockResolvedValue(false);
        expect((await call(POST, 'POST', 'enrollment.confirm', { subject: 'a', body: 'b' })).status).toBe(502);
    });

    it('refuses operations', async () => {
        as({ isOperations: true });
        expect((await call(POST, 'POST', 'enrollment.confirm', { subject: 'a', body: 'b' })).status).toBe(403);
        expect(sendTemplateTest).not.toHaveBeenCalled();
    });
});
