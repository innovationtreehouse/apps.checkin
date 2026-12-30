/**
 * @jest-environment node
 *
 * GET /api/cron/qbo-posting when steps crash: every later step still runs and the run names each one.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { runDonationDepositHandOver } from '@checkin/bulk-donation';
import { runIncomeOrphanSweep } from '@checkin/income';
import { authenticateRequest } from '@/lib/auth';
import { refreshQuickBooksLists } from '@/lib/finance/quickBooksLists';
import { currentPostingWarnings } from '@/lib/finance/postingRuns';
import { requestPostingRun, runPostingQueue } from '@/lib/finance/quickBooksPosting';
import prisma from '@/lib/prisma';
import { GET } from '../route';

jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@checkin/bulk-donation', () => ({ runDonationDepositHandOver: jest.fn() }));
jest.mock('@checkin/income', () => ({ runIncomeOrphanSweep: jest.fn() }));
jest.mock('@/lib/finance/quickBooksLists', () => ({ refreshQuickBooksLists: jest.fn() }));
jest.mock('@/lib/finance/quickBooksPosting', () => ({ requestPostingRun: jest.fn(), runPostingQueue: jest.fn() }));
jest.mock('@/lib/finance/postingRuns', () => ({ currentPostingWarnings: jest.fn() }));
jest.mock('@/lib/components/host', () => ({ getOrg: jest.fn().mockResolvedValue({ id: 'org-1', name: 'Org' }) }));
const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

const SECRET = 'qbo-posting-secret-under-test';
const prev = process.env.QBO_POSTING_CRON_SECRET;

afterAll(() => {
    if (prev === undefined) delete process.env.QBO_POSTING_CRON_SECRET;
    else process.env.QBO_POSTING_CRON_SECRET = prev;
});

it('runs every step though each one before it crashed, and names them all on the run', async () => {
    process.env.QBO_POSTING_CRON_SECRET = SECRET;
    jest.mocked(authenticateRequest).mockResolvedValue({ type: 'unauthenticated' });
    const create = jest.fn().mockResolvedValue({});
    prisma.cronRunLog.create = create;
    prisma.cronRunLog.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
    const steps = [refreshQuickBooksLists, requestPostingRun, runDonationDepositHandOver, runIncomeOrphanSweep, runPostingQueue, currentPostingWarnings];
    for (const step of steps) (step as jest.Mock).mockRejectedValue(new Error('database down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await GET(new NextRequest('http://localhost/api/cron/qbo-posting', { headers: { authorization: `Bearer ${SECRET}` } }));

    expect(res.status).toBe(200);
    expect(jest.mocked(requestPostingRun).mock.calls.map(([lane]) => lane)).toEqual(['expense', 'in-kind', 'income']);
    expect(create.mock.calls[0][0].data).toMatchObject({
        job: 'qbo-posting',
        success: true,
        error: 'failed: lists, expense, donation, in-kind, income, income sweep, queue, warnings',
        failuresByKind: { bug: 8 },
    });
});
