/**
 * @jest-environment node
 */
/**
 * GET /api/cron/reconcile-shopify: every step is isolated, so no one step's failure stops the others,
 * and the run records every crashed step and failed row. Every step is mocked; prisma.cronRunLog is stubbed for withCron's stamp.
 */
import { runExpenseCatchUp } from '@checkin/expense';
import { catchUpOrgEvents as catchUpInventoryEvents } from '@checkin/local-inventory';
import { catchUpOrgEvents as catchUpWorkflowEvents, sweepStuckApplying } from '@checkin/workflow-mapping';
import { runReconcile as runIncomeReconcile } from '@checkin/income';
import { discardUnclaimedHeldMail, takeInMailbox, sweepExpiredFiles, sweepInterruptedOcr, sweepOutcomeNotices, sweepStuckUploaded } from '@checkin/receipt';
import { sweepDonorLetters } from '@checkin/bulk-donation';
import { runReconcile } from '@/lib/finance/reconcile';
import { runSaleSweep } from '@/lib/programs/saleSweep';
import { healProgramStock } from '@/lib/shopify/stock';
import prisma from '@/lib/prisma';
import { reportTo } from '@/lib/finishRun';
import { GET } from '../route';

jest.mock('@/lib/emailOutbox', () => ({ retryDueEmails: jest.fn().mockResolvedValue(0) }));
jest.mock('@/lib/finance/reconcile', () => ({ runReconcile: jest.fn() }));
jest.mock('@checkin/expense', () => ({ runExpenseCatchUp: jest.fn() }));
jest.mock('@checkin/income', () => ({ runReconcile: jest.fn() }));
jest.mock('@checkin/local-inventory', () => ({ catchUpOrgEvents: jest.fn() }));
jest.mock('@checkin/workflow-mapping', () => ({ catchUpOrgEvents: jest.fn(), sweepStuckApplying: jest.fn() }));
jest.mock('@checkin/receipt', () => ({ sweepInterruptedOcr: jest.fn(), sweepStuckUploaded: jest.fn(), takeInMailbox: jest.fn(), sweepOutcomeNotices: jest.fn(), discardUnclaimedHeldMail: jest.fn(), sweepExpiredFiles: jest.fn() }));
jest.mock('@checkin/bulk-donation', () => ({ sweepDonorLetters: jest.fn() }));
jest.mock('@/lib/programs/saleSweep', () => ({ runSaleSweep: jest.fn() }));
jest.mock('@/lib/shopify/stock', () => ({ healProgramStock: jest.fn() }));
jest.mock('@/lib/components/host', () => ({ getOrg: jest.fn().mockResolvedValue({ id: 'org-1', name: 'Org' }) }));

const SECRET = 'cron-secret-under-test';
const RECONCILED = { configured: true, ordersScanned: 2, reversalsRaised: 0, failed: 0 };
const SALE_SWEEP = { salesEnded: 0, productsHidden: 0, unpaidNotified: 0, noticesWritten: 0 };
const INCOME = { status: 'unbound' as const };
const PROGRAM_STOCK = { checked: 0, settled: 0 };
const INVENTORY_EVENTS = { processed: 1, duplicate: 0, failed: 0, skipped: 0, reconciled: 0, reconcileFailed: 0, unprocessed: 0, unreadable: false };
const WORKFLOW_EVENTS = { applied: 1, failed: 0, unprocessed: 0, unreadable: false };
const RECEIVING_APPLY = { resolved: 1, failed: 0, applying: 0, skipped: 0, errored: 0 };
const RECEIPT = { swept: 2, failed: 0 };
const RECEIPT_STUCK = { swept: 1, failed: 0 };
const RECEIPT_MAIL = { status: 'unbound' as const };
const RECEIPT_OUTCOMES = { handedOver: 1, failed: 0 };
const DONOR_LETTERS = { handedOver: 1, held: 0, failed: 0 };
const RECEIPT_HELD_DISCARD = { discarded: 1, failed: 0 };
const RECEIPT_RETENTION = { receiptFiles: 1, mailFiles: 0, failed: 0 };
// The one expense result every case uses; a new catch-up step adds its key here.
const EXPENSE: Awaited<ReturnType<typeof runExpenseCatchUp>> = {
    intake: { applied: 0, failed: 0 },
    catalogEvents: { processed: 0, duplicate: 0, failed: 0, unprocessed: 0, unreadable: false },
};
const req = () =>
    new Request('http://localhost/api/cron/reconcile-shopify', { headers: { authorization: `Bearer ${SECRET}` } });

describe('GET /api/cron/reconcile-shopify — expense catch-up step', () => {
    const prev = process.env.CRON_SECRET;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.CRON_SECRET = SECRET;
        process.env.BULK_DONATION_DATABASE_URL = 'postgresql://donations.test/db';
        jest.mocked(sweepDonorLetters).mockResolvedValue(DONOR_LETTERS);
        prisma.cronRunLog.create = jest.fn().mockResolvedValue({});
        prisma.cronRunLog.deleteMany = jest.fn().mockResolvedValue({ count: 0 });
        jest.mocked(runReconcile).mockResolvedValue(RECONCILED);
        jest.mocked(runSaleSweep).mockResolvedValue(SALE_SWEEP);
        jest.mocked(runIncomeReconcile).mockResolvedValue(INCOME);
        jest.mocked(healProgramStock).mockResolvedValue(PROGRAM_STOCK);
        jest.mocked(runExpenseCatchUp).mockResolvedValue(EXPENSE);
        jest.mocked(catchUpInventoryEvents).mockResolvedValue(INVENTORY_EVENTS);
        jest.mocked(catchUpWorkflowEvents).mockResolvedValue(WORKFLOW_EVENTS);
        jest.mocked(sweepStuckApplying).mockResolvedValue(RECEIVING_APPLY);
        jest.mocked(sweepInterruptedOcr).mockResolvedValue(RECEIPT);
        jest.mocked(sweepStuckUploaded).mockResolvedValue(RECEIPT_STUCK);
        jest.mocked(takeInMailbox).mockResolvedValue(RECEIPT_MAIL);
        jest.mocked(sweepOutcomeNotices).mockResolvedValue(RECEIPT_OUTCOMES);
        jest.mocked(discardUnclaimedHeldMail).mockResolvedValue(RECEIPT_HELD_DISCARD);
        jest.mocked(sweepExpiredFiles).mockResolvedValue(RECEIPT_RETENTION);
    });

    afterAll(() => {
        if (prev === undefined) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = prev;
        delete process.env.BULK_DONATION_DATABASE_URL;
    });

    it('returns the expense catch-up counts under the expense key, with no QuickBooks posting', async () => {
        const res = await GET(req());

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({ success: true, ...RECONCILED, saleSweep: SALE_SWEEP, income: INCOME, expense: EXPENSE, programStock: PROGRAM_STOCK, inventoryEvents: INVENTORY_EVENTS, workflowEvents: WORKFLOW_EVENTS, receivingApply: RECEIVING_APPLY, receipt: RECEIPT, receiptStuck: RECEIPT_STUCK, receiptMail: RECEIPT_MAIL, receiptOutcomes: RECEIPT_OUTCOMES, donorLetters: DONOR_LETTERS, receiptHeldDiscard: RECEIPT_HELD_DISCARD, receiptRetention: RECEIPT_RETENTION });
        expect(Object.keys(body.expense).sort()).toEqual(['catalogEvents', 'intake']);
    });

    it("records a held receipt's connection failure and a crashed step by kind", async () => {
        jest.mocked(runExpenseCatchUp).mockImplementation(async () => {
            reportTo('expense')({ lane: 'intake', kind: 'connection', detail: 'receipt 5' });
            return EXPENSE;
        });
        jest.mocked(healProgramStock).mockRejectedValue(new Error('stock db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        await GET(req());

        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ failuresByKind: { connection: 1, bug: 1 } }) });
        logged.mockRestore();
    });

    it('records a crashed step once per lane it runs', async () => {
        jest.mocked(runExpenseCatchUp).mockRejectedValue(new Error('expense db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        await GET(req());

        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ failuresByKind: { bug: 2 } }) });
        logged.mockRestore();
    });

    it('runs every step in order when each one throws, logging each and reporting it as an error', async () => {
        const steps = [runIncomeReconcile, runExpenseCatchUp, healProgramStock, catchUpInventoryEvents, catchUpWorkflowEvents, sweepStuckApplying, sweepInterruptedOcr, sweepStuckUploaded, takeInMailbox, sweepOutcomeNotices, sweepDonorLetters, discardUnclaimedHeldMail, sweepExpiredFiles].map((step) => jest.mocked(step));
        for (const step of steps) step.mockRejectedValue(new Error('step down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        const body = await res.json();
        const failed = { status: 'error' };
        expect(body).toEqual({ success: true, ...RECONCILED, failed: steps.length, saleSweep: SALE_SWEEP, income: failed, expense: failed, programStock: failed, inventoryEvents: failed, workflowEvents: failed, receivingApply: failed, receipt: failed, receiptStuck: failed, receiptMail: failed, receiptOutcomes: failed, donorLetters: failed, receiptHeldDiscard: failed, receiptRetention: failed });
        const order = steps.map((step) => step.mock.invocationCallOrder[0]);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(logged).toHaveBeenCalledTimes(steps.length);
        logged.mockRestore();
    });

    it('a throwing expense step still answers 200 with the reconcile result', async () => {
        jest.mocked(runExpenseCatchUp).mockRejectedValue(new Error('expense db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(runReconcile).toHaveBeenCalledTimes(1);
        expect(await res.json()).toEqual({ success: true, ...RECONCILED, failed: 1, saleSweep: SALE_SWEEP, income: INCOME, expense: { status: 'error' }, programStock: PROGRAM_STOCK, inventoryEvents: INVENTORY_EVENTS, workflowEvents: WORKFLOW_EVENTS, receivingApply: RECEIVING_APPLY, receipt: RECEIPT, receiptStuck: RECEIPT_STUCK, receiptMail: RECEIPT_MAIL, receiptOutcomes: RECEIPT_OUTCOMES, donorLetters: DONOR_LETTERS, receiptHeldDiscard: RECEIPT_HELD_DISCARD, receiptRetention: RECEIPT_RETENTION });
        expect(logged).toHaveBeenCalledWith('[reconcile] expense catch-up failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('a throwing program-stock heal still answers 200 with the reconcile result', async () => {
        jest.mocked(healProgramStock).mockRejectedValue(new Error('stock db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect((await res.json()).programStock).toEqual({ status: 'error' });
        expect(logged).toHaveBeenCalledWith('[reconcile] program stock heal failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('a throwing event catch-up step still answers 200 and runs the other one', async () => {
        jest.mocked(catchUpInventoryEvents).mockRejectedValue(new Error('inventory db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, inventoryEvents: { status: 'error' }, workflowEvents: WORKFLOW_EVENTS });
        expect(logged).toHaveBeenCalledWith('[reconcile] inventory event catch-up failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('a throwing stuck-apply sweep still answers 200 with every other step', async () => {
        jest.mocked(sweepStuckApplying).mockRejectedValue(new Error('workflow db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, workflowEvents: WORKFLOW_EVENTS, receivingApply: { status: 'error' }, receipt: RECEIPT });
        expect(logged).toHaveBeenCalledWith('[reconcile] workflow-mapping stuck-apply sweep failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('a throwing receipt step still answers 200 with every other step', async () => {
        jest.mocked(sweepInterruptedOcr).mockRejectedValue(new Error('receipt db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, ...RECONCILED, failed: 1, saleSweep: SALE_SWEEP, income: INCOME, expense: EXPENSE, programStock: PROGRAM_STOCK, inventoryEvents: INVENTORY_EVENTS, workflowEvents: WORKFLOW_EVENTS, receivingApply: RECEIVING_APPLY, receipt: { status: 'error' }, receiptStuck: RECEIPT_STUCK, receiptMail: RECEIPT_MAIL, receiptOutcomes: RECEIPT_OUTCOMES, donorLetters: DONOR_LETTERS, receiptHeldDiscard: RECEIPT_HELD_DISCARD, receiptRetention: RECEIPT_RETENTION });
        expect(logged).toHaveBeenCalledWith('[reconcile] receipt catch-up failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('a throwing stuck-upload sweep still answers 200 with every other step', async () => {
        jest.mocked(sweepStuckUploaded).mockRejectedValue(new Error('receipt db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, ...RECONCILED, failed: 1, saleSweep: SALE_SWEEP, income: INCOME, expense: EXPENSE, programStock: PROGRAM_STOCK, inventoryEvents: INVENTORY_EVENTS, workflowEvents: WORKFLOW_EVENTS, receivingApply: RECEIVING_APPLY, receipt: RECEIPT, receiptStuck: { status: 'error' }, receiptMail: RECEIPT_MAIL, receiptOutcomes: RECEIPT_OUTCOMES, donorLetters: DONOR_LETTERS, receiptHeldDiscard: RECEIPT_HELD_DISCARD, receiptRetention: RECEIPT_RETENTION });
        expect(logged).toHaveBeenCalledWith('[reconcile] receipt stuck-upload sweep failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('a throwing mail intake still answers 200 with every other step', async () => {
        jest.mocked(takeInMailbox).mockRejectedValue(new Error('gmail down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, receiptMail: { status: 'error' } });
        expect(logged).toHaveBeenCalledWith('[reconcile] receipt mail intake failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('a throwing receipt outcome sweep still answers 200 with the other steps', async () => {
        jest.mocked(sweepOutcomeNotices).mockRejectedValue(new Error('receipt db down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, receiptMail: RECEIPT_MAIL, receiptOutcomes: { status: 'error' } });
        expect(logged).toHaveBeenCalledWith('[reconcile] receipt outcome emails failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('records the cron run as failed when mail intake throws', async () => {
        jest.mocked(takeInMailbox).mockRejectedValue(new Error('gmail down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 1 });
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '1 item(s) failed' }) });
        logged.mockRestore();
    });

    it('records the cron run as failed when the mailbox could not be listed, on top of reconcile failures', async () => {
        jest.mocked(runReconcile).mockResolvedValue({ ...RECONCILED, failed: 2 });
        jest.mocked(takeInMailbox).mockResolvedValue({ status: 'listing_failed', messages: 0, captured: 0, receipts: 0, held: 0, skipped: 0, rejected: 0, failed: 0, deferred: 0, overLimit: 0, overCeiling: 0, unread: 0, ignored: 0, replied: 1, replyFailed: 0 });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 3, receiptMail: { status: 'listing_failed', replied: 1 } });
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '3 item(s) failed' }) });
    });

    it('leaves provisionals the inventory catch-up could not reconcile to the Problems list', async () => {
        jest.mocked(catchUpInventoryEvents).mockResolvedValue({ ...INVENTORY_EVENTS, reconcileFailed: 2 });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 0 });
    });

    it('records the cron run as failed for receipt rows the sweeps could not move', async () => {
        jest.mocked(sweepInterruptedOcr).mockResolvedValue({ swept: 0, failed: 1 });
        jest.mocked(sweepStuckUploaded).mockResolvedValue({ swept: 0, failed: 2 });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 3 });
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '3 item(s) failed' }) });
    });

    it('a throwing Shopify reconcile still runs every other step and records the run as failed', async () => {
        jest.mocked(runReconcile).mockRejectedValue(new Error('mirror down'));
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

        const res = await GET(req());

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, failed: 1, reconcile: { status: 'error' }, saleSweep: SALE_SWEEP, receiptOutcomes: RECEIPT_OUTCOMES, donorLetters: DONOR_LETTERS, receiptHeldDiscard: RECEIPT_HELD_DISCARD, receiptRetention: RECEIPT_RETENTION });
        expect(sweepOutcomeNotices).toHaveBeenCalledTimes(1);
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '1 item(s) failed' }) });
        expect(logged).toHaveBeenCalledWith('[reconcile] Shopify reconcile failed:', expect.any(Error));
        logged.mockRestore();
    });

    it('records the cron run as failed when the sale sweep reports its own error', async () => {
        jest.mocked(runSaleSweep).mockResolvedValue({ error: 'shopify down' });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 1, saleSweep: { error: 'shopify down' } });
    });

    it('records the cron run as failed for an expense catch-up part that failed', async () => {
        jest.mocked(runExpenseCatchUp).mockResolvedValue({ ...EXPENSE, intake: { error: true } });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 1 });
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '1 item(s) failed' }) });
    });

    it('leaves outcome emails the hand-over could not hand over to the Problems list', async () => {
        jest.mocked(sweepOutcomeNotices).mockResolvedValue({ ...RECEIPT_OUTCOMES, failed: 3 });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 0 });
    });

    it('records the cron run as failed for mail items and files the retention steps could not handle', async () => {
        jest.mocked(discardUnclaimedHeldMail).mockResolvedValue({ discarded: 0, failed: 1 });
        jest.mocked(sweepExpiredFiles).mockResolvedValue({ receiptFiles: 0, mailFiles: 0, failed: 2 });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 3 });
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '3 item(s) failed' }) });
    });

    it('leaves receipts the stuck-apply sweep left stuck to the Problems list, not the cron run', async () => {
        jest.mocked(sweepStuckApplying).mockResolvedValue({ ...RECEIVING_APPLY, failed: 1, errored: 2 });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 0 });
    });

    it('leaves failed catalog events to the Problems list, and records the run as failed for a catch-up that could not read the events', async () => {
        jest.mocked(catchUpInventoryEvents).mockResolvedValue({ ...INVENTORY_EVENTS, failed: 1, unreadable: true });
        jest.mocked(catchUpWorkflowEvents).mockResolvedValue({ ...WORKFLOW_EVENTS, failed: 2 });
        jest.mocked(runExpenseCatchUp).mockResolvedValue({ ...EXPENSE, catalogEvents: { ...EXPENSE.catalogEvents, failed: 3, unreadable: true } });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 2 });
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '2 item(s) failed' }) });
    });

    it("records the cron run as failed when workflow-mapping could not read the catalog's events", async () => {
        jest.mocked(catchUpWorkflowEvents).mockResolvedValue({ ...WORKFLOW_EVENTS, unreadable: true });

        const body = await (await GET(req())).json();

        expect(body).toMatchObject({ success: true, failed: 1 });
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: '1 item(s) failed' }) });
    });

    it('records a clean run when the mailbox was read', async () => {
        await GET(req());

        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: null }) });
    });

    it('skips the Shopify reconcile while the payments page holds its lease, and still runs every other step', async () => {
        jest.mocked(runReconcile).mockResolvedValue({ configured: true, ordersScanned: 0, reversalsRaised: 0, failed: 0, leaseHeld: true });

        const res = await GET(req());

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({ leaseHeld: true, failed: 0 });
        expect(takeInMailbox).toHaveBeenCalledTimes(1);
        expect(prisma.cronRunLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ success: true, error: null }) });
    });
});
