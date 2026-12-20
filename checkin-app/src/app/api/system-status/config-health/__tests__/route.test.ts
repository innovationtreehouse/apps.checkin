/**
 * @jest-environment node
 */
/**
 * Auth-gate tests for GET /api/system-status/config-health. withAuth is mocked to a
 * passthrough so GET is the raw handler and we can inject any auth object — the point
 * is the role gate (session + admin/board), not the config computation (unit-tested in
 * lib/__tests__/configHealth.test.ts).
 */
jest.mock('@/lib/auth', () => ({
    withAuth: (_opts: unknown, handler: (req: Request, auth: unknown) => unknown) =>
        (req: Request, auth: unknown) => handler(req, auth),
}));

jest.mock('@/lib/quickbooks/health', () => ({
    getQuickBooksHealth: async () => [{ id: 'quickbooks-connection', label: 'QuickBooks connection', ok: true, detail: 'Connected to the sandbox company.' }],
}));

jest.mock('@/lib/receipt/mailboxHealth', () => ({ getReceiptMailboxHealth: async () => [] }));

jest.mock('@/lib/shopify/accessScopes', () => ({ getShopifyScopeHealth: async () => [] }));

jest.mock('@/lib/membership/agreementFileCheck', () => ({
    agreementVersionChecks: async () => [
        { id: 'agreement-versions-membership', label: 'Membership agreement versions', ok: true, detail: 'Version 8 adopted.' },
        { id: 'agreement-versions-key-volunteer', label: 'Key Volunteer agreement versions', ok: false, detail: 'Version 3 file changed.' },
    ],
}));

jest.mock('@/lib/programs/leaderlessCheck', () => ({
    leaderlessProgramsCheck: async () => ({ id: 'programs-without-leader', label: 'Programs or sessions with no leader', ok: true, detail: '0 programs, 0 sessions' }),
}));

jest.mock('@/lib/statusValuesCheck', () => ({
    statusValuesCheck: async () => ({ id: 'status-values-outside-allowed', label: 'Status values outside the allowed set', ok: true, detail: '0 in all 17 columns.' }),
}));

jest.mock('@/lib/problems', () => ({
    getProblems: jest.fn(async () => ({
        items: [{ library: 'expense', id: 'e1', step: 'intake', href: '/receipts/e1', failedAt: new Date('2026-11-01T12:00:00.000Z') }],
        unread: ['gifts'],
        notices: ['Receipt reading failed 3 times in the last day'],
    })),
}));

import { GET } from '../route';
import prisma from '@/lib/prisma';
import { getProblems } from '@/lib/problems';

const LAST_SUCCESS = new Date('2026-08-06T09:00:00.000Z');

beforeEach(() => {
    prisma.cronRunLog.groupBy = jest.fn().mockResolvedValue([
        { job: 'nightly', _max: { finishedAt: LAST_SUCCESS } },
    ]);
    prisma.cronRunLog.findMany = jest.fn().mockResolvedValue([]);
    prisma.boardSettings.findUnique = jest.fn().mockResolvedValue({ financeAlertEmailAddress: null, boardEmailAddress: 'board@example.org', emailFromAddress: 'Org <no-reply@org.test>' });
});

const req = () => new Request('http://localhost/api/system-status/config-health');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (auth: any) => (GET as any)(req(), auth);

describe('GET /api/system-status/config-health — auth gate', () => {
    it('403 for a signed-in normal user (not sysadmin or board)', async () => {
        const res = await call({ type: 'session', user: { isSysadmin: false, isBoardMember: false } });
        expect(res.status).toBe(403);
    });

    it('200 with the checks list for a board member', async () => {
        const res = await call({ type: 'session', user: { isSysadmin: false, isBoardMember: true } });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(Array.isArray(body.checks)).toBe(true);
        expect(body.checks.some((c: { id: string }) => c.id === 'zoho-esign')).toBe(true);
        expect(body.checks.some((c: { id: string }) => c.id === 'quickbooks-connection')).toBe(true);
        expect(body.checks.some((c: { id: string }) => c.id === 'programs-without-leader')).toBe(true);
        expect(body.checks.some((c: { id: string }) => c.id === 'households-without-lead')).toBe(true);
        // Never leaks secret values — only booleans + labels + detail.
        for (const c of body.checks) {
            expect(typeof c.ok).toBe('boolean');
            expect(Object.keys(c).filter((k) => k !== 'href').sort()).toEqual(['detail', 'id', 'label', 'ok']);
        }
    });

    it('lists the per-agreement version rows beside the agreement bucket row', async () => {
        const res = await call({ type: 'session', user: { isSysadmin: false, isBoardMember: true } });
        const ids = (await res.json()).checks.map((c: { id: string }) => c.id);
        expect(ids).toEqual(expect.arrayContaining([
            'agreement-versions-membership',
            'agreement-versions-key-volunteer',
            'agreement-pdf-s3',
        ]));
        expect(ids).not.toContain('kva-pdf-s3');
    });

    it('200 for a sysadmin', async () => {
        const res = await call({ type: 'session', user: { isSysadmin: true, isBoardMember: false } });
        expect(res.status).toBe(200);
    });

    it('reports each unset Settings → Email address as a failing check linking to the page', async () => {
        const res = await call({ type: 'session', user: { isSysadmin: false, isBoardMember: true } });
        const body = await res.json();
        const addressChecks = body.checks
            .filter((c: { href?: string }) => c.href === '/settings/email')
            .map(({ id, ok }: { id: string; ok: boolean }) => ({ id, ok }));
        expect(addressChecks).toEqual([
            { id: 'finance-alert-address', ok: false },
            { id: 'board-address', ok: true },
            { id: 'sysadmin-address', ok: false },
            { id: 'bg-reviewer-address', ok: false },
            { id: 'finance-contact-address', ok: false },
            { id: 'tax-id-number', ok: false },
            { id: 'from-address', ok: true },
        ]);
    });

    it('carries the cron run ledger alongside the config checks', async () => {
        const res = await call({ type: 'session', user: { isSysadmin: false, isBoardMember: true } });
        const body = await res.json();
        expect(body.cronJobs).toContainEqual({ job: 'nightly', lastSuccessAt: LAST_SUCCESS.toISOString(), stale: null });
    });

    it('carries the receipt flow problems, the libraries\' own lines, and any library it could not read', async () => {
        const res = await call({ type: 'session', user: { isSysadmin: true, isBoardMember: false } });
        const body = await res.json();
        expect(body.problems).toEqual({
            items: [{ library: 'expense', id: 'e1', step: 'intake', href: '/receipts/e1', failedAt: '2026-11-01T12:00:00.000Z' }],
            unread: ['gifts'],
            notices: ['Receipt reading failed 3 times in the last day'],
        });
    });

    it('asks for the Problems page\'s own lines, which the daily email leaves out', async () => {
        await call({ type: 'session', user: { isSysadmin: true, isBoardMember: false } });
        expect(getProblems).toHaveBeenCalledWith(expect.any(Date), { forPage: true });
    });
});
