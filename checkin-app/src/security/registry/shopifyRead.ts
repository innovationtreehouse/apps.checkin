// Shopify-mirror (s-read) route policy: the board's payment queue, its reconcile
// action, and the /api/finance-ops/s-read/* sync, diagnose and match-audit routes. Aggregated by ../registry.ts.
import { defineRoute, type Authorize, type OrderedViewEntry } from '../core';

// No sysadmin view: payment and match-audit data is the board's. The mirror's raw
// payloads and bulk exports are `secret` and never leave; the buyer columns
// (`personal`) leave only through the match audit, which the board uses to trace
// unclaimed orders.
const BOARD: Authorize = { anyRole: ['isBoardMember'] };
const BOARD_VIEW: readonly OrderedViewEntry[] = [
    ['isBoardMember', ['everyones:internal', 'public']],
];
// Finance reads the payment queue and its last-sync line and starts a sync at month
// end, seeing what the board sees; resolving a problem stays the board's.
const FINANCE_OR_BOARD_VIEW: readonly OrderedViewEntry[] = [
    ['isBoardMember', ['everyones:internal', 'public']],
    ['isFinance', ['everyones:internal', 'public']],
];
// The queue shows the family's contact email and the order's buyer email (checkin's Person.email tier).
const QUEUE_VIEW: readonly OrderedViewEntry[] = [
    ['isBoardMember', ['everyones:pii', 'everyones:internal', 'public']],
    ['isFinance', ['everyones:pii', 'everyones:internal', 'public']],
];
const BOARD_AUDIT_VIEW: readonly OrderedViewEntry[] = [
    ['isBoardMember', ['everyones:personal', 'everyones:internal', 'public']],
];

defineRoute({ endpoint: 'GET /api/finance-ops/payments', authorize: 'finance-or-board', envelope: null, returns: ['PaymentQueueRow', 'PaymentQueueLiveOrder', 'PaymentQueueOrder', 'PaymentQueueOrderAttribute', 'PaymentQueueOrderLine', 'PaymentQueueRelatedOrder'], orderedView: QUEUE_VIEW, financeView: { records: [{ key: 'PaymentQueueRow', id: 'id', model: 'PaymentException' }] } });
defineRoute({ endpoint: 'GET /api/finance-ops/s-read/sync', authorize: 'finance-or-board', envelope: 'run', returns: ['SyncRun'], orderedView: FINANCE_OR_BOARD_VIEW });
defineRoute({ endpoint: 'GET /api/finance-ops/s-read/sync/status', authorize: 'finance-or-board', envelope: null, returns: ['SReadSyncStatus', 'SyncRun'], orderedView: FINANCE_OR_BOARD_VIEW });
defineRoute({ endpoint: 'POST /api/finance-ops/s-read/sync', authorize: 'finance-or-board', envelope: null, returns: ['SReadSyncTrigger'], orderedView: FINANCE_OR_BOARD_VIEW });
defineRoute({ endpoint: 'POST /api/finance-ops/payments/reconcile', authorize: 'finance-or-board', envelope: null, returns: ['PaymentReconcileRun'], orderedView: FINANCE_OR_BOARD_VIEW });
defineRoute({ endpoint: 'GET /api/finance-ops/s-read/diagnose', authorize: BOARD, envelope: 'steps', returns: ['SReadDiagnoseStep'], orderedView: BOARD_VIEW });
defineRoute({ endpoint: 'GET /api/finance-ops/s-read/match-audit', authorize: BOARD, envelope: null, returns: ['MatchAuditReport', 'MatchAuditVariantCoverage', 'MatchAuditOrderRow', 'MatchAuditMembershipRow', 'MatchAuditEnrollmentRow'], orderedView: BOARD_AUDIT_VIEW, financeView: { records: [{ key: 'MatchAuditReport', id: 'orders[].orderLegacyId', model: 'ShopOrder' }, { key: 'MatchAuditReport', id: 'memberships[].processId', model: 'OrgMembershipProcess' }, { key: 'MatchAuditReport', id: 'memberships[].membershipId', model: 'OrgMembership' }, { key: 'MatchAuditReport', id: ['enrollments[].programId', 'enrollments[].personId'], model: 'ProgramParticipant' }] } });
defineRoute({ endpoint: 'POST /api/finance-ops/s-read/match-audit/track', authorize: BOARD, envelope: null, returns: ['MatchAuditTrackResult'], orderedView: BOARD_VIEW });
