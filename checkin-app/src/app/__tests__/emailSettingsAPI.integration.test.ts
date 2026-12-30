/**
 * @jest-environment node
 */
/**
 * Integration tests for the email settings APIs: the sender identity and the templates.
 */

import { GET as EMAIL_GET, PUT as EMAIL_PUT } from '@/app/api/settings/email/route';
import { GET as TEMPLATES_GET } from '@/app/api/settings/templates/route';
import { PUT as TEMPLATE_PUT } from '@/app/api/settings/templates/[key]/route';
import prisma from '@/lib/prisma';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { getServerSession } from 'next-auth/next';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

function asBoard(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: true } });
}
function asUser(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember: false } });
}
function jsonReq(method: string, body?: unknown) {
    return new Request('http://localhost:4000/x', { method, ...(body ? { body: JSON.stringify(body) } : {}) }) as never;
}

const TAG = 'email-settings-test';
const ACK_KEYS = ['scholarship.ackMembership', 'scholarship.ackProgram', 'scholarship.ackProgramHoldFailed'];

/** The ACK copy as the settings page reads it: the saved rows from GET /api/settings/templates. */
async function ackCopy() {
    const res = await TEMPLATES_GET(jsonReq('GET'));
    expect(res.status).toBe(200);
    const rows: { key: string; subject: string; body: string }[] = (await res.json()).templates;
    const row = (key: string) => rows.find((r) => r.key === key);
    return {
        subject: row('scholarship.ackMembership')?.subject ?? null,
        membershipBody: row('scholarship.ackMembership')?.body ?? null,
        programBody: row('scholarship.ackProgram')?.body ?? null,
    };
}

describe('Email sender-identity settings API', () => {
    let boardId: number, plainId: number;
    let restoreBoardSettings: () => Promise<void> = async () => {};

    async function wipe() {
        const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const ids = hhs.map((h) => h.id);
        if (ids.length) {
            await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
            await prisma.household.deleteMany({ where: { id: { in: ids } } });
        }
    }

    beforeAll(async () => {
        await wipe();
        boardId = (await fixtureClient.person.create({ data: { name: 'Board', isBoardMember: true, isHouseholdLead: true, household: { create: { name: `Board HH ${TAG}` } } } })).id;
        plainId = (await fixtureClient.person.create({ data: { name: 'Plain', householdId: await householdWithLead(fixtureClient, { name: `Plain HH ${TAG}` }) } })).id;
        restoreBoardSettings = await snapshotBoardSettings();
    });

    afterAll(async () => {
        await restoreBoardSettings();
        await prisma.emailTemplate.deleteMany({ where: { key: { in: ACK_KEYS } } });
        await wipe();
        await prisma.$disconnect();
    });

    it('non-board cannot read', async () => {
        asUser(plainId);
        expect((await EMAIL_GET(jsonReq('GET'))).status).toBe(403);
    });

    it('board reads, sets a valid identity (both header shapes), and reads it back', async () => {
        asBoard(boardId);
        expect((await EMAIL_GET(jsonReq('GET'))).status).toBe(200);

        const put = await EMAIL_PUT(jsonReq('PUT', {
            emailFromAddress: 'Treehouse <noreply@updates.example.org>',
            emailReplyToAddress: 'board@example.org',
        }));
        expect(put.status).toBe(200);
        const saved = (await put.json()).settings;
        expect(saved.emailFromAddress).toBe('Treehouse <noreply@updates.example.org>');
        expect(saved.emailReplyToAddress).toBe('board@example.org');
    });

    it('reads every setting as unset without creating the row, and the first save creates it', async () => {
        asBoard(boardId);
        const saved = await prisma.boardSettings.findUnique({ where: { id: 1 } });
        await prisma.boardSettings.deleteMany({ where: { id: 1 } });

        const get = await EMAIL_GET(jsonReq('GET'));
        expect(get.status).toBe(200);
        expect((await get.json()).settings).toMatchObject({ emailFromAddress: null, boardEmailAddress: null });
        expect(await prisma.boardSettings.count()).toBe(0);

        expect((await EMAIL_PUT(jsonReq('PUT', { boardEmailAddress: 'board@example.org' }))).status).toBe(200);
        expect((await prisma.boardSettings.findUnique({ where: { id: 1 } }))?.boardEmailAddress).toBe('board@example.org');

        if (saved) await prisma.boardSettings.update({ where: { id: 1 }, data: saved });
    });

    it('rejects a malformed From and keeps the previous value', async () => {
        asBoard(boardId);
        await EMAIL_PUT(jsonReq('PUT', { emailFromAddress: 'Good <ok@example.org>' }));
        const bad = await EMAIL_PUT(jsonReq('PUT', { emailFromAddress: 'not-an-email' }));
        expect(bad.status).toBe(400);
        const after = (await (await EMAIL_GET(jsonReq('GET'))).json()).settings;
        expect(after.emailFromAddress).toBe('Good <ok@example.org>');
    });

    it('accepts a comma-separated Reply-To list', async () => {
        asBoard(boardId);
        const put = await EMAIL_PUT(jsonReq('PUT', { emailReplyToAddress: 'info@example.org, ops@example.org' }));
        expect(put.status).toBe(200);
        const saved = (await put.json()).settings;
        expect(saved.emailReplyToAddress).toBe('info@example.org, ops@example.org');
    });

    it('rejects a Reply-To list with one malformed entry and keeps the previous value', async () => {
        asBoard(boardId);
        await EMAIL_PUT(jsonReq('PUT', { emailReplyToAddress: 'info@example.org, ops@example.org' }));
        const bad = await EMAIL_PUT(jsonReq('PUT', { emailReplyToAddress: 'info@example.org, not-an-email' }));
        expect(bad.status).toBe(400);
        const after = (await (await EMAIL_GET(jsonReq('GET'))).json()).settings;
        expect(after.emailReplyToAddress).toBe('info@example.org, ops@example.org');
    });

    it('empty strings clear back to null (env default From, no Reply-To)', async () => {
        asBoard(boardId);
        const cleared = await EMAIL_PUT(jsonReq('PUT', { emailFromAddress: '', emailReplyToAddress: '' }));
        expect(cleared.status).toBe(200);
        const s = (await cleared.json()).settings;
        expect(s.emailFromAddress).toBeNull();
        expect(s.emailReplyToAddress).toBeNull();
    });

    it('GET omits the scholarship notify list', async () => {
        asBoard(boardId);
        const res = await EMAIL_GET(jsonReq('GET'));
        expect(res.status).toBe(200);
        expect((await res.json()).settings).not.toHaveProperty('scholarshipNotifyEmail');
    });

    it('PUT round-trips the scholarship ACK subject + both bodies', async () => {
        asBoard(boardId);
        const put = await EMAIL_PUT(jsonReq('PUT', {
            scholarshipAckSubject: 'Custom subject',
            scholarshipAckMembershipBody: 'Custom membership body.',
            scholarshipAckProgramBody: 'Custom program body for {{programName}}.',
        }));
        expect(put.status).toBe(200);

        expect(await ackCopy()).toEqual({
            subject: 'Custom subject',
            membershipBody: 'Custom membership body.',
            programBody: 'Custom program body for {{programName}}.',
        });

        const rows = await prisma.emailTemplate.findMany({ where: { key: { in: ACK_KEYS } }, orderBy: { key: 'asc' } });
        expect(rows.map(({ key, subject, body, updatedBy }) => ({ key, subject, body, updatedBy }))).toEqual([
            { key: 'scholarship.ackMembership', subject: 'Custom subject', body: 'Custom membership body.', updatedBy: boardId },
            { key: 'scholarship.ackProgram', subject: 'Custom subject', body: 'Custom program body for {{programName}}.', updatedBy: boardId },
            { key: 'scholarship.ackProgramHoldFailed', subject: 'Custom subject', body: '', updatedBy: boardId },
        ]);
    });

    it('an unchanged ACK subject leaves a program subject edited elsewhere alone', async () => {
        asBoard(boardId);
        await EMAIL_PUT(jsonReq('PUT', { scholarshipAckSubject: 'Shared', scholarshipAckMembershipBody: 'm', scholarshipAckProgramBody: 'p' }));
        await prisma.emailTemplate.update({ where: { key: 'scholarship.ackProgram' }, data: { subject: 'Program only' } });

        await EMAIL_PUT(jsonReq('PUT', { scholarshipAckSubject: 'Shared', scholarshipAckMembershipBody: 'm2', scholarshipAckProgramBody: 'p' }));

        const program = await prisma.emailTemplate.findUniqueOrThrow({ where: { key: 'scholarship.ackProgram' } });
        expect(program.subject).toBe('Program only');
        expect((await prisma.emailTemplate.findUniqueOrThrow({ where: { key: 'scholarship.ackMembership' } })).body).toBe('m2');
    });

    it('rejects a {{programName}} the membership ACK cannot fill, saving nothing', async () => {
        asBoard(boardId);
        await EMAIL_PUT(jsonReq('PUT', { scholarshipAckSubject: 'Before' }));
        const bad = await EMAIL_PUT(jsonReq('PUT', { scholarshipAckSubject: 'About {{programName}}' }));
        expect(bad.status).toBe(400);
        expect((await bad.json()).error).toMatch(/programName/);
        expect((await ackCopy()).subject).toBe('Before');
    });

    it('blank ACK fields clear back to null (default copy applies)', async () => {
        asBoard(boardId);
        await EMAIL_PUT(jsonReq('PUT', { scholarshipAckSubject: 'x', scholarshipAckMembershipBody: 'y', scholarshipAckProgramBody: 'z' }));
        const cleared = await EMAIL_PUT(jsonReq('PUT', { scholarshipAckSubject: '', scholarshipAckMembershipBody: '  ', scholarshipAckProgramBody: '' }));
        expect(cleared.status).toBe(200);
        expect(await ackCopy()).toEqual({ subject: null, membershipBody: null, programBody: null });
        expect(await prisma.emailTemplate.count({ where: { key: { in: ACK_KEYS } } })).toBe(0);
    });

    it('rejects an over-length ACK body and keeps the previous value', async () => {
        asBoard(boardId);
        await EMAIL_PUT(jsonReq('PUT', { scholarshipAckMembershipBody: 'Good body.' }));
        const tooLong = 'x'.repeat(5001);
        const bad = await EMAIL_PUT(jsonReq('PUT', { scholarshipAckMembershipBody: tooLong }));
        expect(bad.status).toBe(400);
        expect((await ackCopy()).membershipBody).toBe('Good body.');
    });

    it('saves two wordings of one email sent at once, keeps the later one, and audits both', async () => {
        asBoard(boardId);
        const key = 'enrollment.confirm';
        const audits = { tableName: 'EmailTemplate', actorId: boardId, newData: { path: ['key'], equals: key } };
        const wordings = ['First', 'Second'].map((word) => ({ subject: `${word}: {{programName}}`, body: `${word} wording for {{name}}.` }));
        await prisma.emailTemplate.deleteMany({ where: { key } });
        try {
            const saves = await Promise.all(wordings.map((wording) => TEMPLATE_PUT(jsonReq('PUT', wording), { params: Promise.resolve({ key }) })));
            expect(saves.map((res) => res.status)).toEqual([200, 200]);

            const rows = await prisma.auditLog.findMany({ where: audits, orderBy: { id: 'asc' } });
            expect(rows).toHaveLength(2);
            const [earlier, later] = rows;
            expect(earlier.oldData).toEqual({ key, subject: null, body: null });
            expect(later.oldData).toEqual(earlier.newData);
            expect(wordings.map((wording) => ({ key, ...wording }))).toEqual(expect.arrayContaining([earlier.newData, later.newData]));
            const { subject, body } = await prisma.emailTemplate.findUniqueOrThrow({ where: { key } });
            expect({ key, subject, body }).toEqual(later.newData);
        } finally {
            await prisma.emailTemplate.deleteMany({ where: { key } });
            await prisma.auditLog.deleteMany({ where: audits });
        }
    });
});
