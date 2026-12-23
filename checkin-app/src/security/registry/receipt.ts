// Receipt library route policy. Aggregated by ../registry.ts.
import { defineFileRoute, defineRoute, type OrderedViewEntry } from '../core';

// Submitters are adult members or Treehouse Volunteers (`receipt-submitter`)
// and read only their own receipts: `their_own` resolves on the row's uploadedByUserId or
// reimburseePersonId against the session id, and grants no pii, so donor and reimbursee names
// never come back to the uploader or the reimbursee. Both views carry a bare `public` token for the receipt ids, which admits every `public`
// field on every returned row with no row gate; receipt ids are the only such fields today
// (__tests__/receipt-public-fields.test.ts). FINANCE acts org-wide; BOARD reads alongside
// FINANCE (finance's superuser) but takes no finance action. Sysadmins get
// nothing extra, except the automatic-reading switch below, which
// the owner opened to sysadmins. A route shared by both audiences lists
// isFinance first; the route passes `access: "finance"` to the library exactly
// when that view matched, else `"submitter"`.
const FINANCE = ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public'] as const;
const OWN = ['their_own:personal', 'their_own:internal', 'public'] as const;

const SUBMITTER_VIEW: readonly OrderedViewEntry[] = [['authenticated', OWN]];
const SHARED_VIEW: readonly OrderedViewEntry[] = [['isFinance', FINANCE], ['authenticated', OWN]];
const SHARED_READ_VIEW: readonly OrderedViewEntry[] = [
    ['isFinance', FINANCE],
    ['isBoardMember', FINANCE],
    ['authenticated', OWN],
];
const FINANCE_VIEW: readonly OrderedViewEntry[] = [['isFinance', FINANCE]];
const FINANCE_READ_VIEW: readonly OrderedViewEntry[] = [['isFinance', FINANCE], ['isBoardMember', FINANCE]];

// Submitter only: the caller's own receipts.
defineRoute({ endpoint: 'POST /api/receipts/upload', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView', 'ReceiptLineView'], orderedView: SUBMITTER_VIEW });
defineRoute({ endpoint: 'GET /api/receipts/mine', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SUBMITTER_VIEW, financeView: { records: [{ key: 'ReceiptView', id: 'id', model: 'Receipt' }] } });
defineRoute({ endpoint: 'POST /api/receipts/[id]/submitter-confirm', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SUBMITTER_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/acknowledge-rejection', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SUBMITTER_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/submitter-discard', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SUBMITTER_VIEW });
// Only the uploader discards; finance rejects instead, and the Board does neither.
defineRoute({ endpoint: 'POST /api/receipts/[id]/discard', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SUBMITTER_VIEW });
defineRoute({ endpoint: 'PUT /api/receipts/[id]/reimbursement', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SUBMITTER_VIEW });
defineRoute({ endpoint: 'PUT /api/receipts/[id]/in-kind', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SUBMITTER_VIEW });
// The people an uploader may name as reimbursee on upload, matching ?q=: each one's id
// and name, both `public` on Person, and nothing else.
defineRoute({ endpoint: 'GET /api/receipts/reimbursee-options', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptReimburseeOption'], orderedView: [['authenticated', ['public']]] });

// The confirmation that signs a reimbursement: the person reimbursed reads and
// confirms their own (`their_own` on reimburseePersonId), whatever their
// membership or role; a Board member reads and confirms one whose reimbursee has
// no account. Any signed-in person is admitted because the reimbursee can be
// anyone named; the library refuses everyone but the reimbursee and that Board
// member, and confirming grants nothing else. `their_own:personal` shows the
// signer the reason on their own note in lieu of a receipt. The Board entry holds
// it too, because a Board member who is the person reimbursed matches that entry
// first; it shows no Board member anyone else's reason here.
const CONFIRMATION_VIEW: readonly OrderedViewEntry[] = [['isBoardMember', ['everyones:internal', 'their_own:personal']], ['authenticated', ['their_own:personal', 'their_own:internal']]];
defineRoute({ endpoint: 'GET /api/receipts/confirmations', authorize: 'authenticated', envelope: null, returns: ['ReceiptConfirmationView', 'ReceiptConfirmationLineView'], orderedView: CONFIRMATION_VIEW, financeView: { records: [{ key: 'ReceiptConfirmationView', id: 'id', model: 'Receipt' }] } });
defineRoute({ endpoint: 'POST /api/receipts/[id]/confirmation', authorize: 'authenticated', envelope: null, returns: ['ReceiptConfirmationView', 'ReceiptConfirmationLineView'], orderedView: CONFIRMATION_VIEW });

// What became of the reimbursements someone else uploaded for the caller, read
// by the person reimbursed alone (`their_own` on reimburseePersonId), with the
// approvers' and finance's reasons. Any signed-in person is admitted because the
// reimbursee can be anyone named; the library lists only the caller's own.
defineRoute({ endpoint: 'GET /api/receipts/reimbursements', authorize: 'authenticated', envelope: null, returns: ['ReceiptReimbursedView'], orderedView: [['authenticated', ['their_own:personal', 'their_own:internal']]], financeView: { records: [{ key: 'ReceiptReimbursedView', id: 'id', model: 'Receipt' }] } });

// Shared: a submitter on their own receipt, or FINANCE on any.
defineRoute({ endpoint: 'GET /api/receipts/needs-attention', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SHARED_VIEW, financeView: { records: [{ key: 'ReceiptView', id: 'id', model: 'Receipt' }] } });
// The person a receipt names as reimbursee opens it, its file and its rotation
// whatever their membership or role (`receipt-viewer`), in the submitter view, so
// no names. Every other action on a receipt keeps its own gate.
defineRoute({ endpoint: 'GET /api/receipts/[id]', authorize: 'receipt-viewer', envelope: null, returns: ['ReceiptView', 'ReceiptLineView', 'ReceiptDuplicateNotice', 'ReceiptOutcomeNoticeView'], orderedView: SHARED_READ_VIEW, financeView: { records: [{ key: 'ReceiptView', id: 'id', model: 'Receipt' }] } });
// Anyone who may view the receipt's file turns its image; a display setting, not an edit.
defineRoute({ endpoint: 'PUT /api/receipts/[id]/rotation', authorize: 'receipt-viewer', envelope: null, returns: ['ReceiptView'], orderedView: SHARED_READ_VIEW });
defineRoute({ endpoint: 'PATCH /api/receipts/[id]', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SHARED_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/line-items', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptLineView'], orderedView: SHARED_VIEW });
defineRoute({ endpoint: 'PATCH /api/receipts/[id]/line-items/[lineItemId]', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptLineView'], orderedView: SHARED_VIEW });
defineRoute({ endpoint: 'DELETE /api/receipts/[id]/line-items/[lineItemId]', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptLineView'], orderedView: SHARED_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/retry-ocr', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SHARED_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/resubmit', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptView'], orderedView: SHARED_VIEW });

// FINANCE reads (BOARD too).
defineRoute({ endpoint: 'GET /api/receipts', authorize: 'finance-or-board', envelope: null, returns: ['ReceiptView'], orderedView: FINANCE_READ_VIEW, financeView: { records: [{ key: 'ReceiptView', id: 'id', model: 'Receipt' }] } });
defineRoute({ endpoint: 'GET /api/receipts/queue-counts', authorize: 'finance-or-board', envelope: null, returns: ['ReceiptQueueCounts'], orderedView: FINANCE_READ_VIEW });
defineRoute({ endpoint: 'GET /api/receipts/[id]/audit-logs', authorize: 'finance-or-board', envelope: null, returns: ['ReceiptAuditLog'], orderedView: FINANCE_READ_VIEW, financeView: { records: [{ key: 'ReceiptAuditLog', id: 'receiptId', model: 'Receipt' }] } });
defineRoute({ endpoint: 'GET /api/receipts/settings', authorize: 'finance-or-board', envelope: null, returns: ['ReceiptOrgSettings'], orderedView: FINANCE_READ_VIEW });
// A receipt's duplicate group: org-wide, since its members may be anyone's receipts.
defineRoute({ endpoint: 'GET /api/receipts/[id]/duplicate-group', authorize: 'finance-or-board', envelope: null, returns: ['ReceiptDuplicateGroup', 'ReceiptDuplicateMember'], orderedView: FINANCE_READ_VIEW, financeView: { records: [{ key: 'ReceiptDuplicateGroup', id: { param: 'id' }, model: 'Receipt' }, { key: 'ReceiptDuplicateGroup', id: 'members[].id', model: 'Receipt' }, { key: 'ReceiptDuplicateGroup', id: 'members[].copyOfId', model: 'Receipt' }, { key: 'ReceiptDuplicateGroup', id: 'dismissed[]', model: 'Receipt' }] } });
// Finance review's Duplicates tab: one row per group, across anyone's receipts.
defineRoute({ endpoint: 'GET /api/receipts/duplicate-queue', authorize: 'finance-or-board', envelope: null, returns: ['ReceiptDuplicateQueueRow'], orderedView: FINANCE_READ_VIEW, financeView: { records: [{ key: 'ReceiptDuplicateQueueRow', id: 'id', model: 'Receipt' }] } });

// FINANCE actions.
defineRoute({ endpoint: 'POST /api/receipts/[id]/approve', authorize: 'finance', envelope: null, returns: ['ReceiptView'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/reject', authorize: 'finance', envelope: null, returns: ['ReceiptView'], orderedView: FINANCE_VIEW });
// Duplicate-group decisions: one pair, with its undo, or the whole group.
defineRoute({ endpoint: 'POST /api/receipts/[id]/not-this-one', authorize: 'finance', envelope: null, returns: ['ReceiptDuplicateGroup', 'ReceiptDuplicateMember'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'DELETE /api/receipts/[id]/not-this-one/[otherId]', authorize: 'finance', envelope: null, returns: ['ReceiptDuplicateGroup', 'ReceiptDuplicateMember'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/different-purchases', authorize: 'finance', envelope: null, returns: ['ReceiptView'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/keep-this-one', authorize: 'finance', envelope: null, returns: ['ReceiptView'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/restart-flow', authorize: 'finance', envelope: null, returns: ['ReceiptView'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/[id]/push-to-inventory', authorize: 'finance', envelope: null, returns: ['ReceiptPushResult'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/import', authorize: 'finance', envelope: null, returns: ['ReceiptImportResult'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'PUT /api/receipts/settings', authorize: 'finance', envelope: null, returns: ['ReceiptOrgSettings'], orderedView: FINANCE_VIEW });

// The automatic-reading switch, apart from the other receipt settings: sysadmin,
// FINANCE and BOARD turn it off and on. Every receipt submitter
// reads it, so their page can hide "Read it again" while reading is off; the
// three switching roles are Treehouse Volunteers, so they are submitters too.
const OCR_SWITCH_VIEW: readonly OrderedViewEntry[] = [['authenticated', ['public']]];
defineRoute({ endpoint: 'GET /api/receipts/settings/ocr', authorize: 'receipt-submitter', envelope: null, returns: ['ReceiptOcrSwitch'], orderedView: OCR_SWITCH_VIEW });
defineRoute({ endpoint: 'PUT /api/receipts/settings/ocr', authorize: { anyRole: ['isSysadmin', 'isFinance', 'isBoardMember'] }, envelope: null, returns: ['ReceiptOcrSwitch'], orderedView: OCR_SWITCH_VIEW });

// FINANCE and BOARD reset one person's daily automatic-reading allowance, for a
// reason.
defineRoute({ endpoint: 'POST /api/receipts/allowance/[personId]/reset', authorize: 'finance-or-board', envelope: null, returns: ['ReceiptOcrAllowance'], orderedView: [['isFinance', ['public']], ['isBoardMember', ['public']]] });

// Gmail mail queue: FINANCE only (the sender address is read by FINANCE alone).
defineRoute({ endpoint: 'GET /api/receipts/mail-items', authorize: 'finance', envelope: null, returns: ['ReceiptMailItem'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/mail-items/[id]/assign', authorize: 'finance', envelope: null, returns: ['ReceiptMailItem'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/mail-items/[id]/discard', authorize: 'finance', envelope: null, returns: ['ReceiptMailItem'], orderedView: FINANCE_VIEW });

// Finance's mail catch-up: POST starts one background intake pass under the mail lease; GET reads whether one is running and the last run's counts. FINANCE only, like the queue.
defineRoute({ endpoint: 'GET /api/receipts/mail-items/catch-up', authorize: 'finance', envelope: null, returns: ['ReceiptMailCatchUp'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'POST /api/receipts/mail-items/catch-up', authorize: 'finance', envelope: null, returns: ['ReceiptMailCatchUp'], orderedView: FINANCE_VIEW });
// Replay of one captured email from the stored copy, for the catch-up button's
// people: FINANCE only. The answer is the outcome, never the email, its key or headers.
defineRoute({ endpoint: 'POST /api/receipts/mail-messages/[id]/replay', authorize: 'finance', envelope: null, returns: ['ReceiptMailReplay'], orderedView: FINANCE_VIEW });
// The captured emails a replay can act on, for the mail page: FINANCE only. Each
// row is its id, times, when its copy expires, whether it expired and its processing error, never the storage key.
defineRoute({ endpoint: 'GET /api/receipts/mail-messages', authorize: 'finance', envelope: null, returns: ['ReceiptMailMessageView'], orderedView: FINANCE_VIEW });

// Mail aliases: the extra addresses a person's
// receipt mail may come from. FINANCE and the BOARD list, add, remove and
// approve anyone's. The address is `pii`, like Person.email.
const ALIAS_VIEW: readonly OrderedViewEntry[] = [
    ['isFinance', ['everyones:pii', 'everyones:internal', 'public']],
    ['isBoardMember', ['everyones:pii', 'everyones:internal', 'public']],
];
defineRoute({ endpoint: 'GET /api/finance/mail-aliases', authorize: 'finance-or-board', envelope: null, returns: ['PersonMailAlias'], orderedView: ALIAS_VIEW });
defineRoute({ endpoint: 'POST /api/finance/mail-aliases', authorize: 'finance-or-board', envelope: null, returns: ['PersonMailAlias'], orderedView: ALIAS_VIEW });
defineRoute({ endpoint: 'DELETE /api/finance/mail-aliases/[id]', authorize: 'finance-or-board', envelope: null, returns: ['PersonMailAlias'], orderedView: ALIAS_VIEW });
defineRoute({ endpoint: 'POST /api/finance/mail-aliases/[id]/approve', authorize: 'finance-or-board', envelope: null, returns: ['PersonMailAlias'], orderedView: ALIAS_VIEW });

// A receipt submitter lists, adds and removes their own extra addresses, waiting
// or approved, from the household page. `their_own` on PersonMailAlias.personId:
// nobody reads another person's addresses here, household leads included.
const OWN_ALIAS_VIEW: readonly OrderedViewEntry[] = [['authenticated', ['their_own:pii', 'their_own:internal', 'public']]];
defineRoute({ endpoint: 'GET /api/household/mail-aliases', authorize: 'receipt-submitter', envelope: null, returns: ['PersonMailAlias'], orderedView: OWN_ALIAS_VIEW });
defineRoute({ endpoint: 'POST /api/household/mail-aliases', authorize: 'receipt-submitter', envelope: null, returns: ['PersonMailAlias'], orderedView: OWN_ALIAS_VIEW });
defineRoute({ endpoint: 'DELETE /api/household/mail-aliases/[id]', authorize: 'receipt-submitter', envelope: null, returns: ['PersonMailAlias'], orderedView: OWN_ALIAS_VIEW });

// The addresses people added for themselves and finance has not yet approved, each
// with the person's name, so the mail queue names who claimed a held item's sender.
// FINANCE only, like the queue.
defineRoute({ endpoint: 'GET /api/receipts/mail-items/claims', authorize: 'finance', envelope: null, returns: ['PersonMailAlias'], orderedView: [['isFinance', ['everyones:pii', 'everyones:internal', 'public']]] });

// Mailbox ignore list: FINANCE only, kept beside the mail queue. A held mail
// item joins it through the discard route above (`ignoreFile: true`).
defineRoute({ endpoint: 'POST /api/receipts/[id]/ignore-file', authorize: 'finance', envelope: null, returns: ['ReceiptIgnoredFileView'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'GET /api/receipts/ignored-files', authorize: 'finance', envelope: null, returns: ['ReceiptIgnoredFileView'], orderedView: FINANCE_VIEW });
defineRoute({ endpoint: 'DELETE /api/receipts/ignored-files/[id]', authorize: 'finance', envelope: null, returns: ['ReceiptIgnoredFileView'], orderedView: FINANCE_VIEW });

// Receipt flow status: how many receipts, receiving records and expenses sit in
// each state, counts only. FINANCE and BOARD read every section.
// INVENTORY_MANAGER reads the receiving section alone,
// tiered `public` like the receiving queue counts; its view holds no `internal`
// grant, so the receipt and expense sections strip.
defineRoute({
    endpoint: 'GET /api/receipt-flow/status',
    authorize: { anyRole: ['isFinance', 'isBoardMember', 'isInventoryManager'] },
    envelope: null,
    returns: ['ReceiptFlowStatus'],
    orderedView: [
        ['isFinance', ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
        ['isInventoryManager', ['public']],
    ],
});

// Files: the only way receipt bytes leave. Naming each field here
// makes it file-only, so the JSON stripper drops it on every route. Headers are
// fixed by fileHandler per content type: images inline under a CSP sandbox, PDF
// inline without one, text only as an attachment, nosniff on all.
defineFileRoute({
    endpoint: 'GET /api/receipts/[id]/file',
    authorize: 'receipt-viewer',
    orderedView: [['isFinance', ['everyones:pii']], ['isBoardMember', ['everyones:pii']], ['authenticated', ['their_own:pii']]],
    file: { model: 'Receipt', field: 'fileBlob' },
});
defineFileRoute({
    endpoint: 'GET /api/receipts/mail-items/[id]/file',
    authorize: 'finance',
    orderedView: [['isFinance', ['everyones:pii']]],
    file: { model: 'ReceiptMailItem', field: 'fileBlob' },
});
