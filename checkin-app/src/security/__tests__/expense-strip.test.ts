/**
 * @jest-environment node
 */
/**
 * Boundary coverage for the expense classifications. Money, vendor,
 * QuickBooks refs and settings are `internal`; person ids, usernames and the
 * reimbursee are `pii`; free text and stored payloads are `personal`. So a view
 * that grants `internal` only (a bucket approver's filtered rows) sees amounts
 * but not who signed, who is reimbursed or what anyone wrote, and the
 * FINANCE/BOARD view (pii + personal + internal) sees all of it.
 */
import { stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import { getRoute, type Token } from '@/security/core';
import * as expenseGenerated from '@/security/generated/expense-classifications';
import * as expenseSynthetic from '@/security/expenseSyntheticClassifications';
import '@/security/registry';

const ctx: CallerContext = {
    selfId: 1,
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

const INTERNAL_ONLY: readonly Token[] = ['everyones:internal', 'public'];
const FINANCE_VIEW: readonly Token[] = ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public'];

const expenseMaps: Record<string, Record<string, string>> = {
    ...expenseGenerated.classifications,
    ...expenseSynthetic.classifications,
};

const strip = (model: string, row: object, tokens: readonly Token[]) =>
    stripValue(model, row, tokens, ctx) as Record<string, unknown>;

describe('expense tiering', () => {
    it('has no secret and no public field anywhere, and only the fault text is finance', () => {
        for (const [model, fields] of Object.entries(expenseMaps)) {
            for (const [field, tier] of Object.entries(fields)) {
                const pattern = `${model}.${field}` === 'Expense.qbFaultText' ? /:finance$/ : /:(internal|personal|pii)$/;
                expect(`${model}.${field}:${tier}`).toMatch(pattern);
            }
        }
    });

    it('tiers who signed, every actor and the reimbursee pii', () => {
        const pii = Object.entries(expenseMaps)
            .flatMap(([model, fields]) => Object.entries(fields).filter(([, t]) => t === 'pii').map(([f]) => `${model}.${f}`))
            .sort();
        expect(pii).toEqual([
            'Expense.boardAuthorizedByHousehold',
            'Expense.boardAuthorizedByUserId',
            'Expense.boardAuthorizedByUsername',
            'Expense.reimburseePersonId',
            'Expense.reimbursementFor',
            'Expense.submitterId',
            'ExpenseAuditLog.userId',
            'ExpenseAuditLog.username',
            'ExpenseFlag.checkedOffByUserId',
            'ExpenseFlag.checkedOffByUsername',
            'ExpenseLineItem.capitalBudgetOwnerId',
            'ExpenseLineSignoff.signerHousehold',
            'ExpenseLineSignoff.signerUserId',
            'ExpenseLineSignoff.signerUsername',
            'ExpenseOrgAuditLog.actorUserId',
            'ExpenseOrgAuditLog.actorUsername',
            'ExpenseOrgSettingsChange.actorUserId',
            'ExpenseOrgSettingsChange.actorUsername',
            'ExpenseQbCandidateView.vendorRef',
            'ExpenseQbMatchExclusion.excludedByUserId',
            'ExpenseQbMatchExclusion.excludedByUsername',
            'ExpenseQbVendorOption.displayName',
            'ExpenseReceiptReview.approvedByUserId',
            'ExpenseReimburseeVendor.reimburseePersonId',
            'ExpenseReimburseeView.name',
            'ExpenseReimburseeView.personId',
            'ExpenseTaxApproval.approvedByUserId',
            'LineItemOwnerApproval.decidedByHousehold',
            'LineItemOwnerApproval.decidedByUserId',
        ]);
    });

    it('tiers a field named for a person pii, in generated and synthetic shapes alike', () => {
        const misTiered = Object.entries(expenseMaps).flatMap(([model, fields]) =>
            Object.entries(fields)
                .filter(([field, tier]) => /(UserId|Username|PersonId|^personId)$/.test(field) && tier !== 'pii')
                .map(([field, tier]) => `${model}.${field}:${tier}`));
        expect(misTiered).toEqual([]);
    });

    it('tiers the org settings internal', () => {
        expect(new Set(Object.values(expenseGenerated.classifications.ExpenseOrgSettings))).toEqual(new Set(['internal']));
    });
});

describe('expense stripper', () => {
    const expense = () => ({
        id: 'e-1',
        orgId: 'treehouse',
        submitterId: 7,
        vendorName: 'Acme',
        receiptTotalCents: 4200,
        needsReimbursement: true,
        reimbursementFor: 'Pat Doe',
        reimburseePersonId: 8,
        state: 'owner_approval',
    });

    it('an internal-only view keeps the money and strips the submitter and reimbursee', () => {
        expect(strip('Expense', expense(), INTERNAL_ONLY)).toEqual({
            id: 'e-1',
            orgId: 'treehouse',
            vendorName: 'Acme',
            receiptTotalCents: 4200,
            needsReimbursement: true,
            state: 'owner_approval',
        });
    });

    it('the finance view sees the submitter and reimbursee', () => {
        expect(strip('Expense', expense(), FINANCE_VIEW)).toEqual(expense());
    });

    describe("a stuck expense's last error on its detail read", () => {
        const view = (role: string) =>
            getRoute('GET /api/expense/expenses/[id]')?.orderedView.find(([r]) => r === role)?.[1] ?? [];
        const stuck = { id: 'e-1', qbMatchState: 'NEEDS_FINANCE', qbFirstFailedAt: '2026-11-01T00:00:00Z', qbLastError: 'QBO create Purchase failed: socket hang up' };

        it.each(['isFinance', 'isBoardMember'])('reaches the %s view', (role) => {
            expect(strip('Expense', stuck, view(role))).toEqual(stuck);
        });

        it('is stripped from a bucket approver, who keeps when it got stuck', () => {
            expect(strip('Expense', stuck, view('authenticated'))).toEqual({ id: 'e-1', qbMatchState: 'NEEDS_FINANCE', qbFirstFailedAt: '2026-11-01T00:00:00Z' });
        });

        it('is stripped from its own submitter too: the gate admits approvers only, and the approver view grants no their_own', () => {
            expect(getRoute('GET /api/expense/expenses/[id]')?.authorize).toBe('expense-approver');
            const own = { ...stuck, submitterId: ctx.selfId };
            expect(strip('Expense', own, view('authenticated'))).not.toHaveProperty('qbLastError');
        });
    });

    describe("why the expense's outcome email is stuck, on its detail read", () => {
        const view = (role: string) =>
            getRoute('GET /api/expense/expenses/[id]')?.orderedView.find(([r]) => r === role)?.[1] ?? [];
        const notice = { failureReason: 'Not handed to the email outbox: connection refused' };

        it('is returned by the detail route', () => {
            expect(getRoute('GET /api/expense/expenses/[id]')?.returns).toContain('ExpenseOutcomeNoticeView');
        });

        it.each(['isFinance', 'isBoardMember'])('reaches the %s view', (role) => {
            expect(strip('ExpenseOutcomeNoticeView', notice, view(role))).toEqual(notice);
        });

        it('is stripped from a bucket approver', () => {
            expect(strip('ExpenseOutcomeNoticeView', notice, view('authenticated'))).toEqual({});
        });
    });

    describe('the QuickBooks entry the drift check expects, on the detail read', () => {
        const route = () => getRoute('GET /api/expense/expenses/[id]');
        const view = (role: string) => route()?.orderedView.find(([r]) => r === role)?.[1] ?? [];
        const entry = { key: 'expense:e-1', amountCents: 4200, accounts: ['60', '61'], vendorId: '77', txnDate: '2026-09-10' };

        it('is returned by the detail route and logged as a view of the expense', () => {
            expect(route()?.returns).toContain('ExpenseExpectedQbEntry');
            expect(route()?.financeView?.records).toContainEqual({ key: 'ExpenseExpectedQbEntry', id: { param: 'id' }, model: 'Expense' });
        });

        it.each(['isFinance', 'isBoardMember'])('reaches the %s view', (role) => {
            expect(strip('ExpenseExpectedQbEntry', entry, view(role))).toEqual(entry);
        });

        it('passes only its classified fields', () => {
            expect(strip('ExpenseExpectedQbEntry', { ...entry, reimbursementFor: 'Pat Doe' }, FINANCE_VIEW)).toEqual(entry);
        });
    });

    describe('a signed note in lieu of a receipt, on the detail read', () => {
        const route = () => getRoute('GET /api/expense/expenses/[id]');
        const view = (role: string) => route()?.orderedView.find(([r]) => r === role)?.[1] ?? [];
        const earlier = { count: 3 };

        it('returns the count of earlier notes', () => {
            expect(route()?.returns).toContain('ExpenseEarlierNotes');
        });

        it.each(['isFinance', 'isBoardMember'])('shows the count to the %s view', (role) => {
            expect(strip('ExpenseEarlierNotes', earlier, view(role))).toEqual(earlier);
        });

        it('strips the count from a bucket approver', () => {
            expect(strip('ExpenseEarlierNotes', earlier, view('authenticated'))).toEqual({});
        });

        it('strips the reason and the signer from a bucket approver, who keeps the mark', () => {
            const note = {
                id: 'e-1',
                vendorName: 'Acme',
                noteInLieuOfReceipt: true,
                noteInLieuReason: 'paid cash at a yard sale',
                submitterId: 7,
                reimburseePersonId: 7,
                reimbursementFor: 'Pat Doe',
            };
            expect(strip('Expense', note, view('authenticated'))).toEqual({ id: 'e-1', vendorName: 'Acme', noteInLieuOfReceipt: true });
            const signoff = { id: 1, seat: 'SUBMITTER', signerUserId: 7, signerUsername: 'Pat Doe', signerHousehold: 4 };
            expect(strip('ExpenseLineSignoff', signoff, view('authenticated'))).toEqual({ id: 1, seat: 'SUBMITTER' });
        });

        it.each(['isFinance', 'isBoardMember'])('shows the reason to the %s view', (role) => {
            const note = { id: 'e-1', noteInLieuOfReceipt: true, noteInLieuReason: 'paid cash at a yard sale' };
            expect(strip('Expense', note, view(role))).toEqual(note);
        });
    });

    it('an internal-only view strips who signed, through the line relation too', () => {
        const signoff = { id: 1, expenseId: 'e-1', lineItemId: 3, seat: 'TREASURER', signerUserId: 9, signerUsername: 'jordan' };
        expect(strip('ExpenseLineSignoff', signoff, INTERNAL_ONLY)).toEqual({ id: 1, expenseId: 'e-1', lineItemId: 3, seat: 'TREASURER' });

        const line = { id: 3, totalPriceCents: 4200, signoffs: [signoff] };
        expect(strip('ExpenseLineItem', line, INTERNAL_ONLY)).toEqual({
            id: 3,
            totalPriceCents: 4200,
            signoffs: [{ id: 1, expenseId: 'e-1', lineItemId: 3, seat: 'TREASURER' }],
        });
        expect(strip('ExpenseLineSignoff', signoff, FINANCE_VIEW)).toEqual(signoff);
    });

    it('an internal-only view strips the approver and notes on an approval', () => {
        const approval = { id: 2, lineItemId: 3, budgetOwnerId: 5, status: 'approved', decidedByUserId: 9, notes: 'ok by me' };
        expect(strip('LineItemOwnerApproval', approval, INTERNAL_ONLY)).toEqual({ id: 2, lineItemId: 3, budgetOwnerId: 5, status: 'approved' });
    });

    it('an internal-only view strips the stored intake payload', () => {
        const row = { id: 1, receiptId: 'r-1', status: 'applied', payloadJson: '{"reimbursementFor":"Pat Doe"}' };
        expect(strip('ReceivedExpensePayload', row, INTERNAL_ONLY)).toEqual({ id: 1, receiptId: 'r-1', status: 'applied' });
    });

    it('an internal-only view keeps a candidate amount and strips its vendor', () => {
        const candidate = { id: 'qb-7', txnDate: '2026-10-01', totalCents: 4200, accountRef: '35', vendorRef: '81' };
        expect(strip('ExpenseQbCandidateView', candidate, INTERNAL_ONLY)).toEqual({
            id: 'qb-7',
            txnDate: '2026-10-01',
            totalCents: 4200,
            accountRef: '35',
        });
    });

    it('an internal-only view keeps the QuickBooks vendor link and strips the reimbursee', () => {
        const link = { id: 4, orgId: 'treehouse', reimburseePersonId: 8, qbVendorId: '81', createdAt: '2026-10-15' };
        expect(strip('ExpenseReimburseeVendor', link, INTERNAL_ONLY)).toEqual({ id: 4, orgId: 'treehouse', qbVendorId: '81', createdAt: '2026-10-15' });
        expect(strip('ExpenseReimburseeVendor', link, FINANCE_VIEW)).toEqual(link);
    });

    it('an internal-only view strips a QuickBooks Vendor name and the reimbursee', () => {
        const option = { id: '81', displayName: 'Pat Doe' };
        expect(strip('ExpenseQbVendorOption', option, INTERNAL_ONLY)).toEqual({ id: '81' });
        expect(strip('ExpenseQbVendorOption', option, FINANCE_VIEW)).toEqual(option);
        const reimbursee = { personId: 8, name: 'Pat Doe' };
        expect(strip('ExpenseReimburseeView', reimbursee, INTERNAL_ONLY)).toEqual({});
        expect(strip('ExpenseReimburseeView', reimbursee, FINANCE_VIEW)).toEqual(reimbursee);
    });

    it("an internal-only view keeps a line's status and the caller's own acts, and drops any signer", () => {
        const status = {
            lineItemId: 3,
            filled: ['SUBMITTER'],
            missing: ['TREASURER'],
            blocked: [],
            actions: [{ act: 'sign', seat: 'TREASURER', primary: true, noteRequired: false }],
            awaiting: ['Awaiting approval'],
            mayRecordBoardAuthorization: false,
        };
        expect(strip('ExpenseLineSignoffStatus', { ...status, signerUserId: 9, signerUsername: 'jordan' }, INTERNAL_ONLY)).toEqual(status);
        expect(strip('ExpenseLineSignoffStatus', status, ['public'])).toEqual({});
    });

    it('an act on a line passes only its classified fields', () => {
        const act = { act: 'approve', primary: true, noteRequired: false };
        const status = { lineItemId: 3, actions: [{ ...act, ownerUserId: 9, ownerName: 'jordan' }] };
        expect(strip('ExpenseLineSignoffStatus', status, INTERNAL_ONLY)).toEqual({ lineItemId: 3, actions: [act] });
    });

    it('a public-only view sees nothing, settings included', () => {
        const settings = { orgId: 'treehouse', boardReviewTotalCents: 200000, noteInLieuLimitCents: 5000 };
        expect(strip('ExpenseOrgSettings', settings, ['public'])).toEqual({});
        expect(strip('ExpenseOrgSettings', settings, INTERNAL_ONLY)).toEqual(settings);
        expect(strip('Expense', expense(), ['public'])).toEqual({});
    });
});
