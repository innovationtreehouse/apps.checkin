/**
 * @jest-environment node
 */
/**
 * The body shape and length limit on PUT /api/settings/outreach. Roles, tokens and the round trip are covered by
 * settingsOutreach.integration.test.ts.
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown) => unknown) =>
        (req: Request, auth: unknown) => handler(req, auth),
}));

// The shared prisma mock has no $transaction; this one runs the callback on itself.
jest.mock('@/lib/prisma', () => {
    const models: Record<string, unknown> = {};
    const client = new Proxy(models, { get: (target, prop: string) => (target[prop] ??= {}) });
    models.$transaction = (fn: (tx: unknown) => unknown) => fn(client);
    return { __esModule: true, default: client };
});

import { PUT } from '../route';
import prisma from '@/lib/prisma';

const AUTH = { type: 'session', user: { id: 9, isBoardMember: true } };
const put = (body: unknown) =>
    (PUT as unknown as (req: Request, auth: unknown) => Promise<Response>)(
        new Request('http://localhost/api/settings/outreach', { method: 'PUT', body: JSON.stringify(body) }),
        AUTH,
    );

let saveTemplate: jest.Mock;
let removeTemplate: jest.Mock;
let audit: jest.Mock;
beforeEach(() => {
    saveTemplate = jest.fn().mockResolvedValue({});
    removeTemplate = jest.fn().mockResolvedValue({ count: 0 });
    audit = jest.fn().mockResolvedValue({});
    prisma.emailTemplate.findMany = jest.fn().mockResolvedValue([]);
    prisma.emailTemplate.findUnique = jest.fn().mockResolvedValue(null);
    prisma.emailTemplate.upsert = saveTemplate;
    prisma.emailTemplate.deleteMany = removeTemplate;
    prisma.auditLog.create = audit;
});

const FIELDS = [
    ['outreachOpeningSubject', 'outreach.opening', 'subject'],
    ['outreachOpeningBody', 'outreach.opening', 'body'],
    ['outreachReminderSubject', 'outreach.reminder', 'subject'],
    ['outreachReminderBody', 'outreach.reminder', 'body'],
];

describe('PUT /api/settings/outreach: the length limit', () => {
    it.each(FIELDS)('saves a %s of exactly 5,000 characters', async (field, key, part) => {
        const text = 'x'.repeat(5000);
        expect((await put({ [field]: text })).status).toBe(200);
        expect(saveTemplate).toHaveBeenCalledWith(expect.objectContaining({ where: { key }, update: expect.objectContaining({ [part]: text }) }));
    });

    it.each(FIELDS)('refuses a %s of 5,001 characters and saves none of the fields', async (field) => {
        const good = Object.fromEntries(FIELDS.map(([name]) => [name, 'Fine']));
        const res = await put({ ...good, [field]: 'x'.repeat(5001) });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(`${field} must be 5000 characters or fewer`);
        expect(saveTemplate).not.toHaveBeenCalled();
        expect(removeTemplate).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/outreach: the body', () => {
    it.each([null, []])('refuses the body %j and saves nothing', async (body) => {
        const res = await put(body);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('Invalid JSON');
        expect(saveTemplate).not.toHaveBeenCalled();
        expect(removeTemplate).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });
});
