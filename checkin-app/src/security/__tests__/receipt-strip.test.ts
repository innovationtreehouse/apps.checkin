/**
 * @jest-environment node
 */
/**
 * Boundary coverage for the receipt library:
 *
 *   1. File bytes are `pii`, never `secret`, file-only (a file route names
 *      them), and no JSON response view lists a file column, so the stripper
 *      drops them under any token set.
 *   2. Donor and reimbursee names are `pii`: an internal-only view keeps the
 *      money and ids and strips them; the finance view (pii + internal) sees them.
 *   3. ReceiptView (the flattened Receipt + ReceiptDetail row) tiers every field
 *      exactly as the generated models do.
 *   4. An ignore-list entry reaches FINANCE whole and never carries file bytes.
 *   5. A duplicate group reaches FINANCE whole; an internal-only view keeps
 *      only each member's state, and only a pii view holds the uploader.
 *   6. A duplicates queue row reaches FINANCE whole; an internal-only view loses
 *      its receipt id and rejected marker.
 *   7. Audit change values are `pii`: finance and the Board keep them on the
 *      audit-log route; a view holding `personal` but not `pii` loses them.
 */
import '@/security/registry';
import { stripValue } from '@/security/stripper';
import { getRoute, type Role, type Token } from '@/security/core';
import type { CallerContext } from '@/security/access-resolvers';
import * as receiptGenerated from '@/security/generated/receipt-classifications';
import * as receiptSynthetic from '@/security/receiptSyntheticClassifications';
import type { receiptService } from '@checkin/receipt';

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
const FINANCE_VIEW: readonly Token[] = ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public'];

const BYTES = Buffer.from('%PDF-1.7');

function omit(obj: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
    return Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));
}

const receiptView = () => ({
    id: 'r-1',
    orgId: 'treehouse',
    uploadedByUserId: 7,
    fileBlob: BYTES,
    needsReimbursement: true,
    reimbursementFor: 'Sam Lee',
    reimburseePersonId: 7,
    isInKind: true,
    donorFirstName: 'Pat',
    donorLastName: 'Doe',
    donorCompanyName: 'Doe Hardware',
    retailer: 'Acme',
    receiptTotalCents: 6989,
    state: 'financial_review',
    validationNotes: 'rejected: wrong store',
    lineItems: [{ id: 1, receiptId: 'r-1', lineNumber: 1, description: 'Arduino', totalPriceCents: 6989 }],
    reimbursement: { paidOn: null },
    lastPushFailedAt: '2026-10-20T00:00:00.000Z',
    lastError: 'receiver timed out',
});

describe('receipt file bytes', () => {
    it.each([
        ['Receipt', 'fileBlob'],
        ['ReceiptMailItem', 'fileBlob'],
        ['Receipt', 'fileKey'],
        ['ReceiptMailItem', 'fileKey'],
    ] as const)('%s.%s is pii, never secret', (model, field) => {
        const tiers = receiptGenerated.classifications[model] as Record<string, string>;
        expect(tiers[field]).toBe('pii');
    });

    it('no synthetic view lists a file column', () => {
        for (const fields of Object.values(receiptSynthetic.classifications)) {
            expect(Object.keys(fields)).not.toContain('fileBlob');
        }
    });

    it.each([
        ['internal-only', INTERNAL_ONLY],
        ['finance', FINANCE_VIEW],
    ] as const)('ReceiptView drops the file bytes under the %s view', (_name, tokens) => {
        const out = stripValue('ReceiptView', receiptView(), tokens, ctx()) as Record<string, unknown>;
        expect(out).not.toHaveProperty('fileBlob');
        expect(out.id).toBe('r-1');
    });

    it.each([
        ['Receipt', 'internal-only', INTERNAL_ONLY],
        ['Receipt', 'finance', FINANCE_VIEW],
        ['ReceiptMailItem', 'internal-only', INTERNAL_ONLY],
        ['ReceiptMailItem', 'finance', FINANCE_VIEW],
    ] as const)('raw %s drops the file bytes under the %s view', (model, _name, tokens) => {
        const out = stripValue(model, { id: 'r-1', fileBlob: BYTES, mimeType: 'application/pdf' }, tokens, ctx());
        expect(out).toEqual({ id: 'r-1', mimeType: 'application/pdf' });
    });
});

describe('receipt donor and reimbursee names', () => {
    it('an internal-only view keeps money and ids and strips the names and free text', () => {
        const out = stripValue('ReceiptView', receiptView(), INTERNAL_ONLY, ctx()) as Record<string, unknown>;
        expect(out.receiptTotalCents).toBe(6989);
        expect(out.state).toBe('financial_review');
        expect(out.reimburseePersonId).toBe(7);
        expect(out.isInKind).toBe(true);
        expect(out.lineItems).toEqual([{ id: 1, receiptId: 'r-1', lineNumber: 1, description: 'Arduino', totalPriceCents: 6989 }]);
        expect(out.reimbursement).toEqual({ paidOn: null });
        expect(out.lastPushFailedAt).toBe('2026-10-20T00:00:00.000Z');
        for (const f of ['reimbursementFor', 'donorFirstName', 'donorLastName', 'donorCompanyName', 'validationNotes', 'lastError']) {
            expect(out).not.toHaveProperty(f);
        }
    });

    it('the raw Receipt model strips the same names under an internal-only view', () => {
        const row = omit(receiptView(), 'lineItems', 'reimbursement', 'lastPushFailedAt', 'lastError');
        const out = stripValue('Receipt', row, INTERNAL_ONLY, ctx()) as Record<string, unknown>;
        expect(out.uploadedByUserId).toBe(7);
        for (const f of ['reimbursementFor', 'donorFirstName', 'donorLastName', 'donorCompanyName']) {
            expect(out).not.toHaveProperty(f);
        }
    });

    it('the finance view sees the names', () => {
        const out = stripValue('ReceiptView', receiptView(), FINANCE_VIEW, ctx()) as Record<string, unknown>;
        expect(out.reimbursementFor).toBe('Sam Lee');
        expect(out.donorFirstName).toBe('Pat');
        expect(out.donorCompanyName).toBe('Doe Hardware');
        expect(out.validationNotes).toBe('rejected: wrong store');
        expect(out.lastError).toBe('receiver timed out');
    });

    it('an internal-only view strips the audit actor name, values and the mail sender', () => {
        const log = { id: 1, receiptId: 'r-1', userId: 7, username: 'Sam Lee', action: 'field_edit', valueBefore: 'Acme', valueAfter: 'Acme Inc' };
        expect(stripValue('ReceiptAuditLog', log, INTERNAL_ONLY, ctx())).toEqual({ id: 1, receiptId: 'r-1', userId: 7, action: 'field_edit' });
        const mail = { id: 1, senderAddress: 'sam@example.com', status: 'held' };
        expect(stripValue('ReceiptMailItem', mail, INTERNAL_ONLY, ctx())).toEqual({ id: 1, status: 'held' });
    });
});

describe('receipt push failure fields under the submitter view', () => {
    // The submitter's own-set tokens, read from the registry: the list and the single-receipt read.
    const ownTokens = (endpoint: string): readonly Token[] =>
        getRoute(endpoint)?.orderedView.find(([role]) => role === 'authenticated')?.[1] ?? [];
    const asCaller = (selfId: number): CallerContext => ({ ...ctx(), selfId });

    it.each(['GET /api/receipts/mine', 'GET /api/receipts/[id]'])('%s shows the uploader their own receipt\'s failure time and error', (endpoint) => {
        const out = stripValue('ReceiptView', receiptView(), ownTokens(endpoint), asCaller(7)) as Record<string, unknown>;
        expect(out.lastPushFailedAt).toBe('2026-10-20T00:00:00.000Z');
        expect(out.lastError).toBe('receiver timed out');
    });

    it.each(['GET /api/receipts/mine', 'GET /api/receipts/[id]'])('%s strips both from a receipt someone else uploaded', (endpoint) => {
        const out = stripValue('ReceiptView', receiptView(), ownTokens(endpoint), asCaller(8)) as Record<string, unknown>;
        expect(out).not.toHaveProperty('lastPushFailedAt');
        expect(out).not.toHaveProperty('lastError');
    });
});

describe('a note in lieu of a receipt: its reason and payment type', () => {
    const note = { id: 'r-1', uploadedByUserId: 7, reimburseePersonId: 9, noteReason: 'paid cash at a yard sale', notePaymentType: 'cash' };
    const READS = ['GET /api/receipts/mine', 'GET /api/receipts/[id]'];
    const read = (endpoint: string, role: Role, selfId: number) => {
        const tokens = getRoute(endpoint)?.orderedView.find(([r]) => r === role)?.[1] ?? [];
        return stripValue('ReceiptView', note, tokens, { ...ctx(), selfId });
    };

    it.each(READS)('%s shows both to the uploader and to the person reimbursed', (endpoint) => {
        expect(read(endpoint, 'authenticated', 7)).toEqual(note);
        expect(read(endpoint, 'authenticated', 9)).toEqual(note);
    });

    it.each(READS)("%s strips both from someone else's note", (endpoint) => {
        expect(read(endpoint, 'authenticated', 8)).toEqual({ id: 'r-1' });
    });

    it.each(['isFinance', 'isBoardMember'] as const)('%s reads both on any note', (role) => {
        expect(read('GET /api/receipts/[id]', role, 8)).toEqual(note);
    });

    it('an internal-only view keeps the payment type and strips the reason', () => {
        const { noteReason: _reason, ...rest } = note;
        expect(stripValue('ReceiptView', note, INTERNAL_ONLY, ctx())).toEqual(rest);
    });

    describe.each(['GET /api/receipts/confirmations', 'POST /api/receipts/[id]/confirmation'])('waiting for its signature, on %s', (endpoint) => {
        const waiting = { id: 'r-1', reimburseePersonId: 9, noteReason: 'paid cash at a yard sale', notePaymentType: 'cash' };
        const readAs = (role: Role, selfId: number) => {
            const tokens = getRoute(endpoint)?.orderedView.find(([r]) => r === role)?.[1] ?? [];
            return stripValue('ReceiptConfirmationView', waiting, tokens, { ...ctx(), selfId });
        };

        it.each(['authenticated', 'isBoardMember'] as const)('shows both to the person reimbursed, in the %s view', (role) => {
            expect(readAs(role, 9)).toEqual(waiting);
        });

        it('shows neither to another signed-in person', () => {
            expect(readAs('authenticated', 8)).toEqual({});
        });

        it("strips the reason of someone else's note from a Board member", () => {
            const { noteReason: _reason, ...rest } = waiting;
            expect(readAs('isBoardMember', 8)).toEqual(rest);
        });

        it('returns no other field above internal', () => {
            const tiers: Record<string, Record<string, string>> = receiptSynthetic.classifications;
            const aboveInternal = (getRoute(endpoint)?.returns ?? []).flatMap((model) =>
                Object.entries(tiers[model]).filter(([, tier]) => tier !== 'internal').map(([field, tier]) => `${model}.${field}: ${tier}`));
            expect(aboveInternal).toEqual(['ReceiptConfirmationView.noteReason: personal']);
        });
    });
});

describe('receipt audit change values', () => {
    const AUDIT_LOGS = 'GET /api/receipts/[id]/audit-logs';
    const PERSONAL_ONLY: readonly Token[] = ['everyones:personal', 'everyones:internal', 'public'];
    const log = { id: 1, receiptId: 'r-1', userId: 7, username: 'Sam Lee', action: 'in_kind_updated', fieldChanged: 'donorCompanyName', valueBefore: 'Acme', valueAfter: 'Doe Hardware' };

    function tokensFor(role: Role): readonly Token[] {
        const entry = getRoute(AUDIT_LOGS)?.orderedView.find(([r]) => r === role);
        if (!entry) throw new Error(`no orderedView entry for ${role} on ${AUDIT_LOGS}`);
        return entry[1];
    }

    it('are pii', () => {
        expect(receiptGenerated.classifications.ReceiptAuditLog.valueBefore).toBe('pii');
        expect(receiptGenerated.classifications.ReceiptAuditLog.valueAfter).toBe('pii');
    });

    it.each(['isFinance', 'isBoardMember'] as const)('%s keeps them on the audit-log route', (role) => {
        expect(stripValue('ReceiptAuditLog', log, tokensFor(role), ctx())).toEqual(log);
    });

    it('a personal-only view loses them', () => {
        expect(stripValue('ReceiptAuditLog', log, PERSONAL_ONLY, ctx())).toEqual({ id: 1, receiptId: 'r-1', userId: 7, action: 'in_kind_updated', fieldChanged: 'donorCompanyName' });
    });
});

describe('ReceiptView tiering', () => {
    it('matches the generated Receipt and ReceiptDetail tiers field for field', () => {
        // ReceiptRow omits these columns (repositories/receipt.ts listShape).
        const receipt = omit(receiptGenerated.classifications.Receipt, 'fileBlob', 'fileKey', 'fileSize', 'donorSyncSeq', 'firstFailedAt', 'donorEmail', 'donorNoEmail');
        // Who confirmed a receipt and the Board's reason stay off the view; the reimbursee's confirmation view covers confirming.
        // The rejection acknowledgement reaches the view as the `rejectionUnacknowledged` flag.
        const detail = omit(receiptGenerated.classifications.ReceiptDetail, 'id', 'orgId', 'reviewedByUserId', 'reviewedOnBehalfReason', 'rejectionAcknowledgedAt', 'ocrQueuedAt', 'stage');
        // ReceiptDetail has no noteReason or notePaymentType column to compare.
        const view = omit(receiptSynthetic.classifications.ReceiptView, 'noteReason', 'notePaymentType', 'copyOfId', 'copyOfLabel', 'financialReviewReasons', 'complete', 'reimbursement', 'lastPushFailedAt', 'purchaseOutcome', 'rejectionUnacknowledged');
        // The view's `state` is the `stage` column.
        expect(view).toEqual({ ...receipt, ...detail, state: receiptGenerated.classifications.ReceiptDetail.stage });
    });

    it.each(['ReceiptView', 'ReceiptConfirmationView'] as const)('%s carries the fee and marks it as finance data', (model) => {
        const row = { id: 'r-1', tipCents: 250, feeCents: 125 };
        expect(stripValue(model, row, INTERNAL_ONLY, ctx())).toEqual(row);
        expect(receiptSynthetic.marks[model]).toContain('feeCents');
    });

    it('ReceiptLineView is ReceiptLineItem plus the owner stamps', () => {
        const { uploadedByUserId, reimburseePersonId, ...line } = receiptSynthetic.classifications.ReceiptLineView;
        expect(uploadedByUserId).toBe('internal');
        expect(reimburseePersonId).toBe('internal');
        expect(line).toEqual(receiptGenerated.classifications.ReceiptLineItem);
    });
});

describe('ReceiptQueueCounts', () => {
    it('an internal-only view keeps every count', () => {
        const counts = { byState: { financial_review: 2 }, notPushed: 3, failedPushes: 1, actionableByState: { financial_review: 2 } };
        expect(stripValue('ReceiptQueueCounts', counts, INTERNAL_ONLY, ctx())).toEqual(counts);
    });

    it('classifies exactly the fields queueCounts sends', () => {
        // tsc fails here when queueCounts' return type gains or loses a key.
        const sent: Record<keyof Awaited<ReturnType<typeof receiptService.queueCounts>>, true> = {
            actionableByState: true,
            byState: true,
            failedPushes: true,
            notPushed: true,
        };
        expect(Object.keys(receiptSynthetic.classifications.ReceiptQueueCounts).sort()).toEqual(Object.keys(sent).sort());
    });
});

describe('ReceiptIgnoredFileView', () => {
    it('FINANCE gets every field; file bytes and unknown fields are dropped', () => {
        const entry = { id: 1, orgId: 'treehouse', fileHash: 'ab12', reason: 'newsletter logo', addedByUserId: 7, createdAt: '2026-10-17' };
        expect(stripValue('ReceiptIgnoredFileView', { ...entry, fileBlob: BYTES, senderAddress: 'x' }, FINANCE_VIEW, ctx())).toEqual(entry);
    });
});

describe('ReceiptDuplicateGroup', () => {
    const group = () => ({
        members: [
            { id: 'r-1', state: 'rejected', label: 'Rejected as a copy of receipt r-2', copyOfId: 'r-2', uploaderName: 'Pat Doe' },
            { id: 'r-2', state: 'duplicate_flagged', label: 'Possible duplicate', copyOfId: null, uploaderName: 'Sam Roe' },
        ],
        dismissed: ['r-3'],
    });

    it('FINANCE gets every member, label and dismissed id', () => {
        expect(stripValue('ReceiptDuplicateGroup', group(), FINANCE_VIEW, ctx())).toEqual(group());
    });

    it('an internal-only view keeps the public receipt ids and strips the rejection reason and uploader', () => {
        expect(stripValue('ReceiptDuplicateGroup', group(), INTERNAL_ONLY, ctx())).toEqual({
            members: [{ id: 'r-1', state: 'rejected', copyOfId: 'r-2' }, { id: 'r-2', state: 'duplicate_flagged', copyOfId: null }],
            dismissed: ['r-3'],
        });
    });

    it("a view holding personal but not pii keeps the label and strips the uploader's name", () => {
        const { uploaderName: _name, ...rest } = group().members[0];
        expect(stripValue('ReceiptDuplicateMember', group().members[0], ['everyones:personal', 'everyones:internal', 'public'], ctx())).toEqual(rest);
    });
});

describe('ReceiptDuplicateQueueRow', () => {
    const row = { id: 'r-1', retailer: 'Acme', receiptDate: '2026-10-01', receiptTotalCents: 1000, memberCount: 3, includesRejected: true, oldestHeldAt: '2026-10-02' };

    it('FINANCE gets every field', () => {
        expect(stripValue('ReceiptDuplicateQueueRow', row, FINANCE_VIEW, ctx())).toEqual(row);
    });

    it('an internal-only view keeps the public receipt id and strips the rejected marker', () => {
        const { includesRejected: _rejected, ...rest } = row;
        expect(stripValue('ReceiptDuplicateQueueRow', row, INTERNAL_ONLY, ctx())).toEqual(rest);
    });
});
