/**
 * @jest-environment node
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

const AUTH = { type: 'session', user: { id: 9, isSysadmin: false, isBoardMember: true } };
const put = (body: unknown) =>
    (PUT as unknown as (req: Request, auth: unknown) => Promise<Response>)(
        new Request('http://localhost/api/settings/email', { method: 'PUT', body: JSON.stringify(body) }),
        AUTH,
    );

let upsert: jest.Mock;
let audit: jest.Mock;
beforeEach(() => {
    upsert = jest.fn().mockImplementation(({ update }) => Promise.resolve(update));
    audit = jest.fn().mockResolvedValue({});
    prisma.boardSettings.upsert = upsert;
    prisma.boardSettings.findUnique = jest.fn().mockResolvedValue(null);
    prisma.auditLog.create = audit;
    prisma.emailTemplate.findMany = jest.fn().mockResolvedValue([]);
});

const BARE_ADDRESS_FIELDS = ['boardEmailAddress', 'sysadminEmailAddress', 'bgReviewerEmailAddress', 'financeContactEmail'];
/** The bounced mark a change of each list address clears; the finance contact address is no list. */
const BOUNCED: Record<string, string> = {
    financeAlertEmailAddress: 'financeAlertEmailBouncedAt',
    boardEmailAddress: 'boardEmailBouncedAt',
    sysadminEmailAddress: 'sysadminEmailBouncedAt',
    bgReviewerEmailAddress: 'bgReviewerEmailBouncedAt',
};
const cleared = (field: string) => (BOUNCED[field] ? { [BOUNCED[field]]: null } : {});

describe('PUT /api/settings/email — group and contact addresses', () => {
    it.each(BARE_ADDRESS_FIELDS)('saves a valid %s and records the edit', async (field) => {
        const res = await put({ [field]: ' list@example.org ' });
        expect(res.status).toBe(200);
        const written = { [field]: 'list@example.org', ...cleared(field) };
        expect(upsert.mock.calls[0][0].update).toEqual(written);
        expect(audit).toHaveBeenCalledWith({
            data: expect.objectContaining({ actorId: 9, action: 'EDIT', tableName: 'BoardSettings', newData: written }),
        });
    });

    it('saves the finance alert address to its own column alone', async () => {
        const res = await put({ financeAlertEmailAddress: ' finance@example.org ' });
        expect(res.status).toBe(200);
        const written = { financeAlertEmailAddress: 'finance@example.org', financeAlertEmailBouncedAt: null };
        expect(upsert.mock.calls[0][0].update).toEqual(written);
        expect(upsert.mock.calls[0][0].create).toEqual({ id: 1, ...written });
        expect(audit).toHaveBeenCalledWith({ data: expect.objectContaining({ newData: written }) });
    });

    it.each(['alertEmailAddress', 'scholarshipNotifyEmail'])('ignores a posted %s on both the update and the create path', async (field) => {
        await put({ [field]: 'old@example.org' });
        expect(upsert.mock.calls[0][0].update).toEqual({});
        expect(upsert.mock.calls[0][0].create).toEqual({ id: 1 });
    });

    it.each([
        ...['financeAlertEmailAddress', ...BARE_ADDRESS_FIELDS].flatMap((field) => [
            [field, 'not-an-email'],
            [field, 'a@example.org, b@example.org'],
            [field, 'List <list@example.org>'],
        ]),
    ])('refuses %s %p and writes nothing', async (field, value) => {
        const res = await put({ [field]: value });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(expect.objectContaining({ error: `${field} must be an email address` }));
        expect(upsert).not.toHaveBeenCalled();
        expect(audit).not.toHaveBeenCalled();
    });

    it.each(BARE_ADDRESS_FIELDS)('clears a blank %s to null', async (field) => {
        await put({ [field]: '' });
        expect(upsert.mock.calls[0][0].update).toEqual({ [field]: null });
    });

    it('clears a blank finance alert address in its own column alone', async () => {
        await put({ financeAlertEmailAddress: '' });
        expect(upsert.mock.calls[0][0].update).toEqual({ financeAlertEmailAddress: null });
    });

    it('keeps every bounced mark when the page is saved with the list addresses unchanged', async () => {
        (prisma.boardSettings.findUnique as jest.Mock).mockResolvedValue({ boardEmailAddress: 'Board@Example.org', sysadminEmailAddress: 'sys@example.org' });
        await put({ boardEmailAddress: ' board@example.org ', sysadminEmailAddress: 'sys@example.org', emailReplyToAddress: 'info@example.org' });
        expect(upsert.mock.calls[0][0].update).toEqual({ boardEmailAddress: 'board@example.org', sysadminEmailAddress: 'sys@example.org', emailReplyToAddress: 'info@example.org' });
    });

    it('clears the bounced mark of only the list whose address changes', async () => {
        (prisma.boardSettings.findUnique as jest.Mock).mockResolvedValue({ boardEmailAddress: 'board@example.org', sysadminEmailAddress: 'sys@example.org' });
        await put({ boardEmailAddress: 'board-new@example.org', sysadminEmailAddress: 'sys@example.org' });
        expect(upsert.mock.calls[0][0].update).toEqual({ boardEmailAddress: 'board-new@example.org', sysadminEmailAddress: 'sys@example.org', boardEmailBouncedAt: null });
    });

    it('clears the bounced mark of a list a person confirms is fixed, and nothing else', async () => {
        await put({ sendAgain: ['boardEmailAddress'] });
        expect(upsert.mock.calls[0][0].update).toEqual({ boardEmailBouncedAt: null });
        expect(audit).toHaveBeenCalledWith({ data: expect.objectContaining({ newData: { boardEmailBouncedAt: null } }) });
    });

    it.each([['boardEmailBouncedAt'], ['emailFromAddress'], ['financeContactEmail'], [1]])('refuses sendAgain naming %p and writes nothing', async (field) => {
        const res = await put({ sendAgain: [field] });
        expect(res.status).toBe(400);
        expect(upsert).not.toHaveBeenCalled();
    });

    it('leaves every bounced mark alone when no list address is saved', async () => {
        await put({ emailReplyToAddress: 'info@example.org' });
        expect(upsert.mock.calls[0][0].update).toEqual({ emailReplyToAddress: 'info@example.org' });
    });
});

describe('PUT /api/settings/email — the org EIN', () => {
    it.each([['12-3456789'], ['123456789'], [' 12-3456789 ']])('stores %p as NN-NNNNNNN', async (value) => {
        const res = await put({ taxIdNumber: value });
        expect(res.status).toBe(200);
        expect(upsert.mock.calls[0][0].update).toEqual({ taxIdNumber: '12-3456789' });
    });

    it('clears it back to unset on blank', async () => {
        await put({ taxIdNumber: '  ' });
        expect(upsert.mock.calls[0][0].update).toEqual({ taxIdNumber: null });
    });

    it.each([['12-345678'], ['1234567890'], ['AB-1234567']])('refuses %p and writes nothing', async (value) => {
        const res = await put({ taxIdNumber: value });
        expect(res.status).toBe(400);
        expect(upsert).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/email — the organization name for donor letters', () => {
    it('saves it as one trimmed line and records the edit', async () => {
        const res = await put({ donorLetterOrgName: '  Example \n Makerspace  ' });
        expect(res.status).toBe(200);
        const written = { donorLetterOrgName: 'Example Makerspace' };
        expect(upsert.mock.calls[0][0].update).toEqual(written);
        expect(audit).toHaveBeenCalledWith({
            data: expect.objectContaining({ actorId: 9, action: 'EDIT', tableName: 'BoardSettings', newData: written }),
        });
    });

    it.each([[''], ['   '], [null]])('clears it back to unset on %p', async (value) => {
        await put({ donorLetterOrgName: value });
        expect(upsert.mock.calls[0][0].update).toEqual({ donorLetterOrgName: null });
    });

    it('leaves it alone when the body does not name it', async () => {
        await put({ taxIdNumber: '12-3456789' });
        expect(upsert.mock.calls[0][0].update).not.toHaveProperty('donorLetterOrgName');
    });

    it('accepts 120 characters, and refuses 121 writing nothing', async () => {
        expect((await put({ donorLetterOrgName: 'x'.repeat(120) })).status).toBe(200);
        upsert.mockClear();
        expect((await put({ donorLetterOrgName: 'x'.repeat(121) })).status).toBe(400);
        expect(upsert).not.toHaveBeenCalled();
    });
});

describe('PUT /api/settings/email — the scholarship email text', () => {
    let saveTemplate: jest.Mock;
    beforeEach(() => {
        saveTemplate = jest.fn().mockResolvedValue({});
        prisma.emailTemplate.findUnique = jest.fn().mockResolvedValue(null);
        prisma.emailTemplate.upsert = saveTemplate;
    });

    const FIELDS = [
        ['scholarshipAckSubject', 'subject'],
        ['scholarshipAckMembershipBody', 'body'],
        ['scholarshipAckProgramBody', 'body'],
    ];

    it.each(FIELDS)('accepts a %s of exactly 5,000 characters, measured after trimming', async (field, part) => {
        const text = 'x'.repeat(5000);
        expect((await put({ [field]: `  ${text}  ` })).status).toBe(200);
        expect(saveTemplate).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ [part]: text }) }));
    });

    it.each(FIELDS)('refuses a %s of 5,001 characters and writes nothing', async (field) => {
        const res = await put({ [field]: 'x'.repeat(5001) });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(`${field} must be 5000 characters or fewer`);
        expect(saveTemplate).not.toHaveBeenCalled();
        expect(upsert).not.toHaveBeenCalled();
    });
});
