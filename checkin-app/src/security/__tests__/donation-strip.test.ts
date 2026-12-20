/**
 * @jest-environment node
 */
/**
 * Boundary coverage for the bulk-donation classifications. Tiers are
 * per field: gift amounts are `internal`, donor identity is `pii`. A view that
 * grants `internal` but not `pii` is the de-identified view — amounts with no
 * names — and the FINANCE/BOARD view (pii + internal) sees both.
 */
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import type { Token } from '@/security/core';

function ctx(): CallerContext {
    return {
        selfId: undefined,
        householdId: undefined,
        isKeyholder: false,
        isKiosk: false,
        programsLed: new Set(),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
    };
}

const INTERNAL_ONLY: readonly Token[] = ['everyones:internal', 'public'];
const FINANCE_VIEW: readonly Token[] = ['everyones:pii', 'everyones:internal', 'public'];

const transaction = () => ({
    id: 1,
    orgId: 'treehouse',
    transactionId: 'BNV-1',
    companyName: 'Acme',
    donationAmountCents: 2500,
    matchAmountCents: 2500,
    donorFirstName: 'Pat',
    donorLastName: 'Doe',
    donorComment: 'in memory of Sam',
    budgetOwnerId: 3,
});

describe('bulk-donation field-stripping (Transaction)', () => {
    it('an internal-only view keeps the amounts and strips donor identity', () => {
        const out = stripValue('Transaction', transaction(), INTERNAL_ONLY, ctx()) as Record<string, unknown>;
        expect(out.donationAmountCents).toBe(2500);
        expect(out.matchAmountCents).toBe(2500);
        expect(out.companyName).toBe('Acme');
        expect(out.budgetOwnerId).toBe(3);
        expect(out.donorFirstName).toBeUndefined();
        expect(out.donorLastName).toBeUndefined();
        expect(out.donorComment).toBeUndefined();
    });

    it('the finance view (pii + internal) sees amounts and donor identity', () => {
        const out = stripValue('Transaction', transaction(), FINANCE_VIEW, ctx()) as Record<string, unknown>;
        expect(out.donationAmountCents).toBe(2500);
        expect(out.donorFirstName).toBe('Pat');
        expect(out.donorLastName).toBe('Doe');
        expect(out.donorComment).toBe('in memory of Sam');
    });

    it('donor identity is stripped through the DisbursementHold relation too', () => {
        const hold = { id: 9, reason: 'NO_MATCH', status: 'PENDING', transaction: transaction() };
        const out = stripValue('DisbursementHold', hold, INTERNAL_ONLY, ctx()) as { transaction: Record<string, unknown> };
        expect(out.transaction.donationAmountCents).toBe(2500);
        expect(out.transaction.donorFirstName).toBeUndefined();
        expect(out.transaction.donorComment).toBeUndefined();
    });
});

describe('bulk-donation field-stripping (comment rules)', () => {
    it('an internal-only view strips the comment-rule text', () => {
        const rule = { id: 1, comment: 'for the robotics team', budgetOwnerId: 3 };
        const out = stripValue('TransactionCommentRule', rule, INTERNAL_ONLY, ctx()) as Record<string, unknown>;
        expect(out.budgetOwnerId).toBe(3);
        expect(out.comment).toBeUndefined();
    });

    it('nav counts are public', () => {
        const out = stripValue('DonationNavCounts', { unassignedQueue: 4, disbursementHolds: 1 }, ['public'], ctx());
        expect(out).toEqual({ unassignedQueue: 4, disbursementHolds: 1 });
    });

    it('an in-kind queue row keeps its receipt fields and never carries a donor', () => {
        const row = {
            id: 1,
            receiptId: 'r-1',
            receiptTotalCents: 2500,
            receiptDate: '2026-09-01',
            moneyReceivedAt: '2026-09-02T00:00:00.000Z',
            donorRecordedAt: null,
            donorFirstName: 'Pat',
            donorLastName: 'Doe',
            donorCompanyName: 'Acme',
        };
        const out = stripValue('InKindQueueItemView', row, FINANCE_VIEW, ctx()) as Record<string, unknown>;
        expect(out).toEqual({
            id: 1,
            receiptId: 'r-1',
            receiptTotalCents: 2500,
            receiptDate: '2026-09-01',
            moneyReceivedAt: '2026-09-02T00:00:00.000Z',
            donorRecordedAt: null,
        });
    });

    it('a queue row keeps its accept-screen fields and strips a donor from the row and its lines', () => {
        const accept = {
            id: 2,
            source: 'manual',
            budgetOwnerId: 4,
            budgetOwnerName: 'Shop',
            bucketAssignedAt: '2026-10-03T00:00:00.000Z',
            totalValueCents: 60000,
            uploadedByUserId: null,
            recordedByUserId: 9,
            donorReplacedAt: '2026-10-02T00:00:00.000Z',
            warnDonorSurnameMatch: true,
            warnDonorIsRecorder: false,
            warnLargeValue: true,
            warnDonorReplaced: true,
            callerConflicted: false,
            allFinanceConflicted: false,
            state: 'waiting',
            waitingOn: ['donor', 'acceptance'],
            outcome: null,
            decidedAt: null,
            replayConflictAt: '2026-10-04T00:00:00.000Z',
            bucketHeld: false,
            revenueBooking: 'unbooked',
            expenseBooking: 'unbooked',
            donationDate: '2026-10-01',
            qbState: 'unmatched',
            qbNote: 'no clearing-account entry on 2026-10-01',
            lines: [{ id: 5, gtin13: null, description: 'Bench vise', quantity: 2, valueCents: 60000, suggestedValueCents: 50000, quickBooksAccountId: '84' }],
        };
        const row = {
            ...accept,
            donorLastName: 'Doe',
            lines: [{ ...accept.lines[0], donorLastName: 'Doe' }],
        };
        expect(stripValue('InKindQueueItemView', row, FINANCE_VIEW, ctx())).toEqual(accept);
    });

    it('an in-kind gift page shows the donor to finance, strips it from the internal-only view, and drops unclassified fields', () => {
        const page = {
            id: 3,
            source: 'receipt',
            receiptId: 'r-3',
            receiptTotalCents: 2500,
            outcome: null,
            state: 'decision',
            waitingOn: ['decision'],
            inventorySourceKey: null,
            inventoryLoadFailureReason: null,
            qbFirstFailedAt: '2026-10-03T00:00:00.000Z',
            qbLastError: 'QuickBooks 500',
            capitalReviewNeeded: true,
            donorNoEmail: false,
            letterState: 'sending',
            lines: [{
                id: 5, gtin13: null, description: 'Bench vise', quantity: 2, valueCents: 2500, suggestedValueCents: null, quickBooksAccountId: null,
                isCapital: true, depreciationYears: 5, capitalBucketId: 4, capitalDecidedAt: '2026-10-04T00:00:00.000Z', registeredAt: null,
            }],
            events: [{ id: 8, eventType: 'IN_KIND_MONEY_RECEIVED', actorUsername: null, occurredAt: '2026-10-02T00:00:00.000Z', payload: null }],
        };
        const donor = { donorFirstName: 'Pat', donorLastName: 'Doe', donorCompanyName: 'Acme', donorEmail: 'pat@example.com' };
        const row = {
            ...page,
            ...donor,
            orgId: 'treehouse',
            uploadedByUserId: 9,
            lines: [{ ...page.lines[0], donorLastName: 'Doe', capitalDecidedByUserId: 9 }],
            events: [{ ...page.events[0], actorUserId: 9 }],
        };
        expect(stripValue('InKindGiftDetailView', row, FINANCE_VIEW, ctx())).toEqual({ ...page, ...donor });
        expect(stripValue('InKindGiftDetailView', row, INTERNAL_ONLY, ctx())).toEqual(page);
    });
});
