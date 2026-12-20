import { describe, it, expect } from 'vitest';
import { create, defineRouter, route, transitionsOf } from '@checkin/lifecycle';
import type { ReceiptState } from '@checkin/receipt-types';
import { receiptMachine, type ReceiptEvent } from '../../workflows/receipt.machine';
import { runPipeline } from '../../workflows/receipt.routing';
import { NEUTRAL_CONTEXT, receiptGuards, type ReceiptMachineContext } from '../../workflows/receipt.guards';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Where `event` takes a receipt in `fromState`; `RUN_PIPELINE` is the router. A move the machine has no edge for leaves it. */
function transition(fromState: ReceiptState, event: ReceiptEvent | 'RUN_PIPELINE', ctx: ReceiptMachineContext = NEUTRAL_CONTEXT): ReceiptState {
  if (event === 'RUN_PIPELINE') return runPipeline.from.includes(fromState) ? receiptMachine.events[route(runPipeline, fromState, ctx)].to : fromState;
  return isLegalTransition(fromState, event) ? receiptMachine.events[event].to : fromState;
}

function isLegalTransition(state: ReceiptState, event: ReceiptEvent): boolean {
  return receiptMachine.events[event].from.includes(state);
}

const isTerminalState = (state: ReceiptState) => Object.values(receiptMachine.events).every((e) => !e.from.includes(state)) && !runPipeline.from.includes(state);

const ctx = {
  dup:       { ...NEUTRAL_CONTEXT, isDuplicate: true },
  badMath:   { ...NEUTRAL_CONTEXT, mathValid: false },
  reimburse: { ...NEUTRAL_CONTEXT, needsReimbursement: true },
  finReview: { ...NEUTRAL_CONTEXT, needsFinancialReview: true },
  clear:     NEUTRAL_CONTEXT,
  finApproved: { ...NEUTRAL_CONTEXT, financialApproved: true, needsFinancialReview: true },
  reimburseConfirmed: { ...NEUTRAL_CONTEXT, needsReimbursement: true, submitterReviewed: true },
};

// ── RUN_PIPELINE guard priority ───────────────────────────────────────────────

describe('RUN_PIPELINE guard priority', () => {
  it('missing details go to the submitter ahead of every other check', () => {
    const c = { ...ctx.dup, detailsMissing: true, mathValid: false, needsFinancialReview: true, submitterReviewed: true };
    expect(transition('uploaded', 'RUN_PIPELINE', c)).toBe('submitter_review');
    expect(transition('flow_error', 'RUN_PIPELINE', c)).toBe('submitter_review');
  });

  it('duplicate takes priority over all', () => {
    const c = { ...ctx.dup, mathValid: false };
    expect(transition('uploaded', 'RUN_PIPELINE', c)).toBe('duplicate_flagged');
  });

  it('math check fires when no duplicate', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', ctx.badMath)).toBe('validation_failed');
  });

  it('submitter_review fires when needs reimbursement and not reviewed', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', ctx.reimburse)).toBe('submitter_review');
  });

  it('submitter_review skipped when already reviewed', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', ctx.reimburseConfirmed)).toBe('receipt_finalized');
  });

  it('financial_review fires on trigger', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', ctx.finReview)).toBe('financial_review');
  });

  it('financial_review skipped when already approved', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', ctx.finApproved)).toBe('receipt_finalized');
  });

  it('falls through to receipt_finalized when all guards pass', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', ctx.clear)).toBe('receipt_finalized');
  });
});

// ── Intake pipeline transitions ───────────────────────────────────────────────

describe('intake pipeline transitions', () => {
  it('duplicate_flagged → DUPLICATE_CLEARED → uploaded', () => {
    expect(transition('duplicate_flagged', 'clearDuplicate')).toBe('uploaded');
  });

  it('validation_failed → RESUBMIT → uploaded', () => {
    expect(transition('validation_failed', 'resubmit')).toBe('uploaded');
  });

  it('financial_review → FINANCIAL_APPROVED → uploaded', () => {
    expect(transition('financial_review', 'approveFinancial')).toBe('uploaded');
  });

  it('REJECT reaches rejected from every open state', () => {
    const open: ReceiptState[] = [
      'uploaded', 'ocr_queued', 'auto_upload', 'ocr_failed', 'duplicate_flagged',
      'validation_failed', 'submitter_review', 'financial_review', 'flow_error',
    ];
    for (const state of open) {
      expect(transition(state, 'reject')).toBe('rejected');
    }
  });

  it('REJECT is illegal from a terminal state', () => {
    for (const state of ['receipt_finalized', 'discarded', 'rejected'] as const) {
      expect(isLegalTransition(state, 'reject')).toBe(false);
    }
  });

  it('submitter_review → SUBMITTER_CONFIRMED → uploaded', () => {
    expect(transition('submitter_review', 'confirmBySubmitter')).toBe('uploaded');
  });

  it('submitter_review → SUBMITTER_DISCARDED → discarded', () => {
    expect(transition('submitter_review', 'discardBySubmitter')).toBe('discarded');
  });

  it('ocr_failed → OCR_RETRY → ocr_queued', () => {
    expect(transition('ocr_failed', 'retryOcr')).toBe('ocr_queued');
  });

  it('ocr_queued → OCR_STARTED → auto_upload: only a claim starts a reading', () => {
    expect(transition('ocr_queued', 'startOcr')).toBe('auto_upload');
    expect(isLegalTransition('auto_upload', 'startOcr')).toBe(false);
    expect(isLegalTransition('ocr_failed', 'startOcr')).toBe(false);
  });

  it('a queued receipt waits while reading is switched off: it never fails unread', () => {
    expect(isLegalTransition('ocr_queued', 'ocrFailed')).toBe(false);
  });

  it('auto_upload → OCR_DELAYED → ocr_queued (allowance used up)', () => {
    expect(transition('auto_upload', 'delayOcr')).toBe('ocr_queued');
    expect(isLegalTransition('ocr_queued', 'delayOcr')).toBe(false);
  });

  it('a queued receipt has no reading result to apply', () => {
    expect(isLegalTransition('ocr_queued', 'ocrSucceeded')).toBe(false);
  });

  it('ocr_failed → RESUBMIT → uploaded', () => {
    expect(transition('ocr_failed', 'resubmit')).toBe('uploaded');
  });

  it('auto_upload → OCR_SUCCEEDED → uploaded', () => {
    expect(transition('auto_upload', 'ocrSucceeded')).toBe('uploaded');
  });

  it('auto_upload → OCR_FAILED → ocr_failed', () => {
    expect(transition('auto_upload', 'ocrFailed')).toBe('ocr_failed');
  });
});

// ── DISCARD from all non-terminal states ──────────────────────────────────────

describe('DISCARD universal event', () => {
  const discardableStates: ReceiptState[] = [
    'uploaded', 'ocr_queued', 'auto_upload', 'ocr_failed', 'duplicate_flagged',
    'validation_failed', 'submitter_review', 'financial_review',
  ];

  for (const state of discardableStates) {
    it(`${state} → DISCARD → discarded`, () => {
      expect(transition(state, 'discard')).toBe('discarded');
    });
  }

  it('receipt_finalized does NOT allow DISCARD', () => {
    expect(isLegalTransition('receipt_finalized', 'discard')).toBe(false);
  });
});

// ── Terminal state invariants ─────────────────────────────────────────────────

describe('terminal states', () => {
  const terminals = ['discarded', 'receipt_finalized', 'rejected'] as const;

  for (const state of terminals) {
    it(`${state} is terminal`, () => {
      expect(isTerminalState(state)).toBe(true);
    });

    it(`${state} rejects DISCARD`, () => {
      expect(isLegalTransition(state, 'discard')).toBe(false);
    });
  }
});

// ── Declared sweep and failure moves ──────────────────────────────────────────

describe('moves the sweeps and the failed flow make', () => {
  it('auto_upload → ocrInterrupted → ocr_failed (a reading whose process died)', () => {
    expect(transition('auto_upload', 'ocrInterrupted')).toBe('ocr_failed');
  });

  it('uploaded → uploadStalled or failFlow → flow_error', () => {
    expect(transition('uploaded', 'uploadStalled')).toBe('flow_error');
    expect(transition('uploaded', 'failFlow')).toBe('flow_error');
  });

  it('flow_error is not re-entered: a flow failing again leaves it where it is', () => {
    expect(isLegalTransition('flow_error', 'failFlow')).toBe(false);
  });
});

// ── The router's declaration ──────────────────────────────────────────────────

describe('defineRouter', () => {
  const guards = { isDuplicate: receiptGuards.isDuplicate };

  it('refuses a last route with a guard', () => {
    expect(() => defineRouter(receiptMachine, { name: 'R', from: ['uploaded'], routes: [{ when: 'isDuplicate', event: 'flagDuplicate' }], guards })).toThrow('last route');
  });

  it('refuses a route whose event does not leave from a router state', () => {
    expect(() =>
      defineRouter(receiptMachine, { name: 'R', from: ['uploaded', 'ocr_queued'], routes: [{ when: 'isDuplicate', event: 'flagDuplicate' }, { event: 'finalize' }], guards }),
    ).toThrow('does not leave from ocr_queued');
  });

  it('route refuses a state the router does not leave from', () => {
    expect(() => route(runPipeline, 'ocr_queued', NEUTRAL_CONTEXT)).toThrow('does not leave from ocr_queued');
  });
});

// ── Email intake stops at submitter_review ────────────────────────────────────

describe('email intake', () => {
  const email = { ...NEUTRAL_CONTEXT, cameByEmail: true };

  it('a mailed receipt stops at submitter_review even when nothing is owed', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', email)).toBe('submitter_review');
  });

  it('a mailed receipt finalizes once its uploader has reviewed it', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', { ...email, submitterReviewed: true })).toBe('receipt_finalized');
  });

  it('an uploaded receipt that owes nothing skips submitter_review', () => {
    expect(transition('uploaded', 'RUN_PIPELINE', { ...NEUTRAL_CONTEXT, cameByEmail: false })).toBe('receipt_finalized');
  });
});

describe('creating a receipt', () => {
  it('starts in uploaded, or in ocr_queued to be read', () => {
    const starts = transitionsOf(receiptMachine).filter((t) => t.event === 'create').map((t) => t.to);
    expect(starts).toEqual(['uploaded', 'ocr_queued']);
  });

  it('refuses any other start before touching the database', async () => {
    await expect(create({}, receiptMachine, { id: 'r', orgId: 'o' }, 'submitter_review')).rejects.toThrow('ReceiptDetail is not created in submitter_review');
  });
});
