import { setup } from 'xstate';
import type { ReceiptEvent } from './receipt.events';
import type { ReceiptMachineContext } from './receipt.guards';
import { NEUTRAL_CONTEXT, receiptGuards } from './receipt.guards';

type GuardArgs = { context: ReceiptMachineContext };

export const receiptXstateMachine = setup({
  types: {
    context: {} as ReceiptMachineContext,
    events: {} as ReceiptEvent,
  },
  guards: {
    detailsMissing:       ({ context }: GuardArgs) => receiptGuards.detailsMissing(context),
    isDuplicate:          ({ context }: GuardArgs) => receiptGuards.isDuplicate(context),
    mathInvalid:          ({ context }: GuardArgs) => receiptGuards.mathInvalid(context),
    needsSubmitterReview: ({ context }: GuardArgs) => receiptGuards.needsSubmitterReview(context),
    needsFinancialReview: ({ context }: GuardArgs) => receiptGuards.needsFinancialReview(context),
  },
}).createMachine({
  id: 'receipt',
  initial: 'uploaded',
  context: NEUTRAL_CONTEXT,

  states: {

    // ── Intake pipeline ─────────────────────────────────────────────────────

    uploaded: {
      on: {
        // Guards evaluated in priority order — first match wins.
        RUN_PIPELINE: [
          { guard: 'detailsMissing',       target: 'submitter_review'  },
          { guard: 'isDuplicate',          target: 'duplicate_flagged' },
          { guard: 'mathInvalid',          target: 'validation_failed' },
          { guard: 'needsSubmitterReview', target: 'submitter_review'  },
          { guard: 'needsFinancialReview', target: 'financial_review'  },
          {                                target: 'receipt_finalized' },
        ],
        DISCARD: { target: 'discarded' },
        REJECT:  { target: 'rejected'  },
      },
    },

    ocr_queued: {
      on: {
        OCR_STARTED: { target: 'auto_upload' },
        DISCARD:     { target: 'discarded'   },
        REJECT:      { target: 'rejected'    },
      },
    },

    auto_upload: {
      on: {
        OCR_SUCCEEDED: { target: 'uploaded'   },
        OCR_FAILED:    { target: 'ocr_failed' },
        // The uploader's daily allowance is used up: the receipt waits for a later reading.
        OCR_DELAYED:   { target: 'ocr_queued' },
        DISCARD:       { target: 'discarded'  },
        REJECT:        { target: 'rejected'   },
      },
    },

    ocr_failed: {
      on: {
        OCR_RETRY: { target: 'ocr_queued'  },
        RESUBMIT:  { target: 'uploaded'    },
        DISCARD:   { target: 'discarded'   },
        REJECT:    { target: 'rejected'    },
      },
    },

    duplicate_flagged: {
      on: {
        DUPLICATE_CLEARED: { target: 'uploaded'  },
        DISCARD:           { target: 'discarded' },
        REJECT:            { target: 'rejected'  },
      },
    },

    validation_failed: {
      on: {
        RESUBMIT: { target: 'uploaded'  },
        DISCARD:  { target: 'discarded' },
        REJECT:   { target: 'rejected'  },
      },
    },

    submitter_review: {
      on: {
        SUBMITTER_CONFIRMED: { target: 'uploaded'  },
        SUBMITTER_DISCARDED: { target: 'discarded' },
        DISCARD:             { target: 'discarded' },
        REJECT:              { target: 'rejected'  },
      },
    },

    financial_review: {
      on: {
        FINANCIAL_APPROVED: { target: 'uploaded'  },
        REJECT:             { target: 'rejected'  },
        DISCARD:            { target: 'discarded' },
      },
    },

    flow_error: {
      on: {
        RUN_PIPELINE: [
          { guard: 'detailsMissing',       target: 'submitter_review'  },
          { guard: 'isDuplicate',          target: 'duplicate_flagged' },
          { guard: 'mathInvalid',          target: 'validation_failed' },
          { guard: 'needsSubmitterReview', target: 'submitter_review'  },
          { guard: 'needsFinancialReview', target: 'financial_review'  },
          {                                target: 'receipt_finalized' },
        ],
        DISCARD: { target: 'discarded' },
        REJECT:  { target: 'rejected'  },
      },
    },

    // ── Terminal states ─────────────────────────────────────────────────────

    receipt_finalized: {
      type: 'final' as const,
    },

    discarded: {
      type: 'final' as const,
    },

    rejected: {
      type: 'final' as const,
    },
  },
});
