/**
 * @jest-environment node
 */
/**
 * Which library handler each thin library route reaches, and who may reach it.
 *
 * Each route file is imported and called through the real handler() or fileHandler(), the
 * security registry and authenticateRequest. Only the libraries' `routes` are replaced, by
 * recorders that note which handler ran, so a row fails when the route is bound to another
 * handler, exports another verb, or admits or refuses the wrong role.
 *
 * WIRING is written by hand. Never generate it from the route files or the registry: it would
 * then agree with any mistake in them. A route whose access rule changes on purpose changes its
 * row here too. What the handlers do is covered in each library's own tests.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';

/** The library handlers that ran, by their path under the package's `routes`. */
const mockReached: string[] = [];

/** What every recorded handler returns: a model bag, or for a file route the stored file. */
let mockReply: Record<string, unknown> = {};

/**
 * Stands in for a package's `routes`: `routes.items.list` called with a request records
 * "items.list". A factory called with anything else, as `routes.inKind.decide("manual")`,
 * returns a handler recorded with its argument, `inKind.decide("manual")`.
 */
function mockRoutes(path = ''): unknown {
    return new Proxy(() => undefined, {
        get: (_target, key) => mockRoutes(path ? `${path}.${String(key)}` : String(key)),
        apply: (_target, _this, [arg]: unknown[]) => {
            if (typeof arg !== 'object' || arg === null || !('req' in arg)) return mockRoutes(`${path}(${JSON.stringify(arg)})`);
            mockReached.push(path);
            return Promise.resolve(mockReply);
        },
    });
}

jest.mock('@checkin/global-catalog', () => ({ routes: mockRoutes() }));
jest.mock('@checkin/local-inventory', () => ({ routes: mockRoutes() }));
jest.mock('@checkin/expense', () => ({ routes: mockRoutes() }));
jest.mock('@checkin/receipt', () => ({ routes: mockRoutes() }));
jest.mock('@checkin/bulk-donation', () => ({ routes: mockRoutes() }));
jest.mock('@checkin/income', () => ({ routes: mockRoutes() }));
jest.mock('@checkin/workflow-mapping', () => ({ routes: mockRoutes() }));
jest.mock('@/lib/receipt/mailAliases', () => ({
    listMailClaims: async () => {
        mockReached.push('listMailClaims');
        return [];
    },
}));
jest.mock('@/lib/finance/financeViewLog', () => ({
    ...jest.requireActual('@/lib/finance/financeViewLog'),
    recordFinanceViewCall: jest.fn().mockResolvedValue(undefined),
}));

const mockApproverId = 6;
jest.mock('@/lib/finance/bucketApprovers', () => ({
    bucketsApprovedBy: async (personId: number) => (personId === mockApproverId ? [1] : []),
}));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

const ADULT_MEMBER = { isActiveOrgMember: true, ageBand: 'adult' };

/** One signed-in caller per kind of access, each holding nothing else. */
const CALLERS = {
    finance: { id: 5, isFinance: true },
    board: { id: 5, isBoardMember: true },
    sysadmin: { id: 5, isSysadmin: true },
    inventoryManager: { id: 5, isInventoryManager: true },
    operations: { id: 5, isOperations: true },
    bucketApprover: { id: mockApproverId },
    programVolunteer: { id: 5, ...ADULT_MEMBER, isProgramVolunteer: true },
    member: { id: 5, ...ADULT_MEMBER },
    nonMember: { id: 5 },
};
type Caller = keyof typeof CALLERS;
const ALL_CALLERS = Object.keys(CALLERS) as Caller[];

const FINANCE: Caller[] = ['finance'];
const FINANCE_OR_BOARD: Caller[] = ['finance', 'board'];
const EXPENSE_APPROVER: Caller[] = ['finance', 'board', 'bucketApprover'];
const INVENTORY_MANAGER: Caller[] = ['inventoryManager'];
const RECEIVING_READER: Caller[] = ['inventoryManager', 'finance', 'board'];
const CLOSE_OUT: Caller[] = ['inventoryManager', 'board'];
const OCR_SWITCHER: Caller[] = ['finance', 'board', 'sysadmin'];
/** Any role holder, and a member who volunteers. */
const VOLUNTEER: Caller[] = ['finance', 'board', 'sysadmin', 'inventoryManager', 'operations', 'programVolunteer'];
const RECEIPT_SUBMITTER: Caller[] = [...VOLUNTEER, 'member'];
const SIGNED_IN: Caller[] = ALL_CALLERS;

type Verb = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const VERBS: Verb[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** The handler reached, or one per caller where the route passes the caller's roles to a factory. */
type Reaches = string | Partial<Record<Caller, string>>;

const WIRING: [Verb, string, Caller[], Reaches][] = [
    // Catalog: volunteers read the finished catalog; the review queues and every write are the inventory manager's.
    ['GET', '/api/catalog/audit', VOLUNTEER, 'audit.get'],
    ['GET', '/api/catalog/categories', VOLUNTEER, 'categories.list'],
    ['POST', '/api/catalog/categories', INVENTORY_MANAGER, 'categories.create'],
    ['PUT', '/api/catalog/categories/[id]', INVENTORY_MANAGER, 'categories.update'],
    ['POST', '/api/catalog/categories/[id]/archive', INVENTORY_MANAGER, 'categories.archive'],
    ['POST', '/api/catalog/categories/[id]/unarchive', INVENTORY_MANAGER, 'categories.unarchive'],
    ['GET', '/api/catalog/conversion-challenges', INVENTORY_MANAGER, 'conversionChallenges.list'],
    ['POST', '/api/catalog/conversion-challenges', INVENTORY_MANAGER, 'conversionChallenges.create'],
    ['POST', '/api/catalog/conversion-challenges/[id]/accept', INVENTORY_MANAGER, 'conversionChallenges.accept'],
    ['POST', '/api/catalog/conversion-challenges/[id]/reject', INVENTORY_MANAGER, 'conversionChallenges.reject'],
    ['GET', '/api/catalog/item-references', VOLUNTEER, 'itemReferences.list'],
    ['POST', '/api/catalog/item-references', INVENTORY_MANAGER, 'itemReferences.create'],
    ['PUT', '/api/catalog/item-references/[id]', INVENTORY_MANAGER, 'itemReferences.update'],
    ['POST', '/api/catalog/item-references/[id]/archive', INVENTORY_MANAGER, 'itemReferences.archive'],
    ['POST', '/api/catalog/item-references/[id]/unarchive', INVENTORY_MANAGER, 'itemReferences.unarchive'],
    ['GET', '/api/catalog/items', VOLUNTEER, 'items.list'],
    ['POST', '/api/catalog/items', INVENTORY_MANAGER, 'items.create'],
    ['GET', '/api/catalog/items/count', VOLUNTEER, 'items.count'],
    ['GET', '/api/catalog/items/[gtin13]', VOLUNTEER, 'items.get'],
    ['PUT', '/api/catalog/items/[gtin13]', INVENTORY_MANAGER, 'items.update'],
    ['POST', '/api/catalog/items/[gtin13]/archive', INVENTORY_MANAGER, 'items.archive'],
    ['POST', '/api/catalog/items/[gtin13]/unarchive', INVENTORY_MANAGER, 'items.unarchive'],
    ['GET', '/api/catalog/proposals/item-references', INVENTORY_MANAGER, 'proposals.list'],
    ['POST', '/api/catalog/proposals/item-references/[id]/approve', INVENTORY_MANAGER, 'proposals.approve'],
    ['POST', '/api/catalog/proposals/item-references/[id]/reject', INVENTORY_MANAGER, 'proposals.reject'],
    ['GET', '/api/catalog/provisional-items', INVENTORY_MANAGER, 'provisionalItems.list'],
    ['POST', '/api/catalog/provisional-items/[id]/approve', INVENTORY_MANAGER, 'provisionalItems.approve'],
    ['POST', '/api/catalog/provisional-items/[id]/map-to-existing', INVENTORY_MANAGER, 'provisionalItems.mapToExisting'],
    ['POST', '/api/catalog/provisional-items/[id]/reject', INVENTORY_MANAGER, 'provisionalItems.reject'],
    ['GET', '/api/catalog/reference-conflicts', INVENTORY_MANAGER, 'referenceConflicts.list'],
    ['PUT', '/api/catalog/reference-conflicts/[id]/resolve', INVENTORY_MANAGER, 'referenceConflicts.resolve'],
    ['GET', '/api/catalog/subcategories', VOLUNTEER, 'subcategories.list'],
    ['POST', '/api/catalog/subcategories', INVENTORY_MANAGER, 'subcategories.create'],
    ['PUT', '/api/catalog/subcategories/[id]', INVENTORY_MANAGER, 'subcategories.update'],
    ['POST', '/api/catalog/subcategories/[id]/archive', INVENTORY_MANAGER, 'subcategories.archive'],
    ['POST', '/api/catalog/subcategories/[id]/unarchive', INVENTORY_MANAGER, 'subcategories.unarchive'],

    // Inventory: volunteers read stock; the log and received deltas show spending, so finance and the Board read them too.
    ['GET', '/api/inventory/inventory-log', RECEIVING_READER, 'ledgers.inventoryLog'],
    ['GET', '/api/inventory/inventory-log/count', RECEIVING_READER, 'ledgers.inventoryLogCount'],
    ['GET', '/api/inventory/inventory-merge-conflicts', INVENTORY_MANAGER, 'provisional.mergeConflicts'],
    ['PUT', '/api/inventory/inventory-merge-conflicts/[id]/resolve', INVENTORY_MANAGER, 'provisional.resolveMergeConflict'],
    ['GET', '/api/inventory/locations', VOLUNTEER, 'locations.list'],
    ['POST', '/api/inventory/locations', INVENTORY_MANAGER, 'locations.create'],
    ['PUT', '/api/inventory/locations/[id]', INVENTORY_MANAGER, 'locations.update'],
    ['DELETE', '/api/inventory/locations/[id]', INVENTORY_MANAGER, 'locations.remove'],
    ['POST', '/api/inventory/locations/[id]/reassign', INVENTORY_MANAGER, 'locations.reassign'],
    ['GET', '/api/inventory/org-items/count', VOLUNTEER, 'orgItems.count'],
    ['GET', '/api/inventory/provisional-items', INVENTORY_MANAGER, 'provisional.provisionalItems'],
    ['POST', '/api/inventory/receive-queue/[id]/fulfill', INVENTORY_MANAGER, 'receiveQueue.fulfill'],
    ['GET', '/api/inventory/received-inventory-deltas', RECEIVING_READER, 'ledgers.receivedInventoryDeltas'],
    ['GET', '/api/inventory/received-inventory-deltas/count', RECEIVING_READER, 'ledgers.receivedInventoryDeltasCount'],
    ['GET', '/api/inventory/received-org-events', INVENTORY_MANAGER, 'ledgers.receivedOrgEvents'],

    // Expense: a bucket's approver works on their own lines; finance and the Board read everything; finance acts.
    ['GET', '/api/expense/account-mapping', FINANCE_OR_BOARD, 'finance.accountMappings'],
    ['POST', '/api/expense/account-mapping', FINANCE, 'finance.createAccountMapping'],
    ['PUT', '/api/expense/account-mapping/[id]', FINANCE, 'finance.updateAccountMapping'],
    ['DELETE', '/api/expense/account-mapping/[id]', FINANCE, 'finance.deleteAccountMapping'],
    ['GET', '/api/expense/account-mapping/catalog', FINANCE_OR_BOARD, 'finance.mappingCatalog'],
    ['POST', '/api/expense/capital-assets/seed', FINANCE, 'finance.capitalSeed'],
    ['GET', '/api/expense/counts', EXPENSE_APPROVER, 'expenses.counts'],
    ['GET', '/api/expense/expense-events', FINANCE_OR_BOARD, 'finance.expenseEvents'],
    ['GET', '/api/expense/expense-events/count', FINANCE_OR_BOARD, 'finance.expenseEventsCount'],
    ['PUT', '/api/expense/expense-holds/[expenseId]/line-items/[lineItemId]/account', FINANCE, 'finance.holdLineAccount'],
    ['POST', '/api/expense/expense-holds/[expenseId]/resubmit', FINANCE, 'finance.holdResubmit'],
    ['GET', '/api/expense/expenses', EXPENSE_APPROVER, 'expenses.list'],
    ['GET', '/api/expense/expenses/count', EXPENSE_APPROVER, 'expenses.count'],
    ['GET', '/api/expense/expenses/[id]', EXPENSE_APPROVER, 'expenses.detail'],
    ['POST', '/api/expense/expenses/[id]/approve-lines', EXPENSE_APPROVER, 'expenses.approveAll'],
    ['POST', '/api/expense/expenses/[id]/capital-review/submit', FINANCE, 'expenses.capitalReview'],
    ['GET', '/api/expense/expenses/[id]/line-item-approvals', EXPENSE_APPROVER, 'expenses.lineItemApprovals'],
    ['POST', '/api/expense/expenses/[id]/line-item-approvals/[approvalId]/approve', EXPENSE_APPROVER, 'expenses.approve'],
    ['POST', '/api/expense/expenses/[id]/line-item-approvals/[approvalId]/assign-owner', FINANCE, 'expenses.assign'],
    ['POST', '/api/expense/expenses/[id]/line-item-approvals/[approvalId]/finance-assign', FINANCE, 'expenses.financeAssignOwner'],
    ['POST', '/api/expense/expenses/[id]/line-item-approvals/[approvalId]/raise-exception', EXPENSE_APPROVER, 'expenses.raise'],
    ['POST', '/api/expense/expenses/[id]/line-item-approvals/[approvalId]/reject', FINANCE, 'expenses.reject'],
    ['POST', '/api/expense/expenses/[id]/line-items/[lineItemId]/signoffs', EXPENSE_APPROVER, 'expenses.sign'],
    ['GET', '/api/expense/expenses/[id]/qb-candidates', FINANCE, 'finance.candidates'],
    ['POST', '/api/expense/expenses/[id]/qb-match', FINANCE, 'finance.match'],
    ['PUT', '/api/expense/expenses/[id]/reimbursee', FINANCE, 'expenses.reimbursee'],
    ['POST', '/api/expense/expenses/[id]/set-depreciation-cycle/submit', FINANCE, 'expenses.depreciationCycle'],
    ['POST', '/api/expense/expenses/[id]/sign-lines', FINANCE_OR_BOARD, 'expenses.signAll'],
    ['GET', '/api/expense/expenses/[id]/signoffs', EXPENSE_APPROVER, 'expenses.signoffs'],
    ['POST', '/api/expense/expenses/[id]/tax-approval', FINANCE, 'expenses.taxApproval'],
    ['GET', '/api/expense/finance-queue', FINANCE_OR_BOARD, 'finance.financeQueue'],
    ['GET', '/api/expense/finance-queue/counts', FINANCE_OR_BOARD, 'finance.financeQueueCounts'],
    ['POST', '/api/expense/flags/[id]/check-off', FINANCE_OR_BOARD, 'finance.checkOff'],
    ['GET', '/api/expense/local-owners', FINANCE_OR_BOARD, 'finance.localOwners'],
    ['GET', '/api/expense/org-settings', FINANCE_OR_BOARD, 'finance.settings'],
    ['PUT', '/api/expense/org-settings', FINANCE_OR_BOARD, 'finance.updateSettings'],
    ['GET', '/api/expense/ownership-map', FINANCE_OR_BOARD, 'finance.ownershipMap'],
    ['PUT', '/api/expense/ownership-map', FINANCE, 'finance.setOwnership'],
    ['GET', '/api/expense/provisional-items', FINANCE_OR_BOARD, 'finance.provisionalItems'],
    ['GET', '/api/expense/qb-accounts', FINANCE_OR_BOARD, 'finance.qbAccounts'],
    ['POST', '/api/expense/qb-accounts', FINANCE, 'finance.createQbAccount'],
    ['PUT', '/api/expense/qb-accounts/[id]', FINANCE, 'finance.updateQbAccount'],
    ['DELETE', '/api/expense/qb-accounts/[id]', FINANCE, 'finance.deleteQbAccount'],
    ['GET', '/api/expense/qb-exclusions', FINANCE_OR_BOARD, 'finance.qbExclusions'],
    ['POST', '/api/expense/qb-exclusions', FINANCE, 'finance.createQbExclusion'],
    ['GET', '/api/expense/queue', EXPENSE_APPROVER, 'expenses.queue'],
    ['GET', '/api/expense/received-expense-payloads', FINANCE_OR_BOARD, 'finance.receivedPayloads'],

    // Receipts: a submitter works on their own; finance and the Board read all; finance acts. The person
    // reimbursed may be anyone, so the routes that show and confirm their own take any signed-in caller.
    ['GET', '/api/receipts', FINANCE_OR_BOARD, 'receipts.list'],
    ['POST', '/api/receipts/[id]/acknowledge-rejection', RECEIPT_SUBMITTER, 'receipts.acknowledgeRejection'],
    ['POST', '/api/receipts/[id]/approve', FINANCE, 'receipts.approve'],
    ['GET', '/api/receipts/[id]/audit-logs', FINANCE_OR_BOARD, 'receipts.auditLogs'],
    ['POST', '/api/receipts/[id]/confirmation', SIGNED_IN, 'receipts.confirmation'],
    ['GET', '/api/receipts/[id]/file', RECEIPT_SUBMITTER, 'receipts.file'],
    ['POST', '/api/receipts/[id]/ignore-file', FINANCE, 'mail.ignoreReceiptFile'],
    ['POST', '/api/receipts/[id]/line-items', RECEIPT_SUBMITTER, 'receipts.addLine'],
    ['PATCH', '/api/receipts/[id]/line-items/[lineItemId]', RECEIPT_SUBMITTER, 'receipts.editLine'],
    ['DELETE', '/api/receipts/[id]/line-items/[lineItemId]', RECEIPT_SUBMITTER, 'receipts.deleteLine'],
    ['POST', '/api/receipts/[id]/push-to-inventory', FINANCE, 'receipts.pushToInventory'],
    ['PUT', '/api/receipts/[id]/reimbursement', RECEIPT_SUBMITTER, 'receipts.reimbursement'],
    ['POST', '/api/receipts/[id]/restart-flow', FINANCE, 'receipts.restartFlow'],
    ['POST', '/api/receipts/[id]/resubmit', RECEIPT_SUBMITTER, 'receipts.resubmit'],
    ['POST', '/api/receipts/[id]/retry-ocr', RECEIPT_SUBMITTER, 'receipts.retryOcr'],
    ['PUT', '/api/receipts/[id]/rotation', RECEIPT_SUBMITTER, 'receipts.rotation'],
    ['POST', '/api/receipts/[id]/submitter-confirm', RECEIPT_SUBMITTER, 'receipts.submitterConfirm'],
    ['POST', '/api/receipts/[id]/submitter-discard', RECEIPT_SUBMITTER, 'receipts.submitterDiscard'],
    ['POST', '/api/receipts/allowance/[personId]/reset', FINANCE_OR_BOARD, 'receipts.resetOcrAllowance'],
    ['GET', '/api/receipts/confirmations', SIGNED_IN, 'receipts.confirmations'],
    ['GET', '/api/receipts/duplicate-queue', FINANCE_OR_BOARD, 'receipts.duplicateQueue'],
    ['GET', '/api/receipts/ignored-files', FINANCE, 'mail.listIgnored'],
    ['DELETE', '/api/receipts/ignored-files/[id]', FINANCE, 'mail.removeIgnored'],
    ['POST', '/api/receipts/import', FINANCE, 'receipts.importBatch'],
    ['GET', '/api/receipts/mail-items/claims', FINANCE, 'listMailClaims'],
    ['POST', '/api/receipts/mail-messages/[id]/replay', FINANCE, 'mail.replay'],
    ['GET', '/api/receipts/mine', RECEIPT_SUBMITTER, 'receipts.mine'],
    ['GET', '/api/receipts/needs-attention', RECEIPT_SUBMITTER, 'receipts.needsAttention'],
    ['GET', '/api/receipts/queue-counts', FINANCE_OR_BOARD, 'receipts.queueCounts'],
    ['GET', '/api/receipts/reimbursee-options', RECEIPT_SUBMITTER, 'receipts.reimburseeOptions'],
    ['GET', '/api/receipts/reimbursements', SIGNED_IN, 'receipts.reimbursements'],
    ['GET', '/api/receipts/settings', FINANCE_OR_BOARD, 'receipts.getSettings'],
    ['PUT', '/api/receipts/settings', FINANCE, 'receipts.updateSettings'],
    ['GET', '/api/receipts/settings/ocr', RECEIPT_SUBMITTER, 'receipts.getOcrSwitch'],
    ['PUT', '/api/receipts/settings/ocr', OCR_SWITCHER, 'receipts.updateOcrSwitch'],

    // Donations: finance and the Board read; finance writes, and the Board also decides in-kind gifts and sets the settings.
    ['GET', '/api/donations/account-map', FINANCE_OR_BOARD, 'rules.listAccountMap'],
    ['POST', '/api/donations/account-map', FINANCE, 'rules.createAccountMap'],
    ['PUT', '/api/donations/account-map/[id]', FINANCE, 'rules.updateAccountMap'],
    ['DELETE', '/api/donations/account-map/[id]', FINANCE, 'rules.deleteAccountMap'],
    ['GET', '/api/donations/comment-rules', FINANCE_OR_BOARD, 'rules.listCommentRules'],
    ['DELETE', '/api/donations/comment-rules/[id]', FINANCE, 'rules.deleteCommentRule'],
    ['GET', '/api/donations/disbursement-events', FINANCE_OR_BOARD, 'disbursements.listEvents'],
    ['GET', '/api/donations/disbursement-holds', FINANCE_OR_BOARD, 'disbursements.listHolds'],
    ['POST', '/api/donations/disbursement-holds/[disbursementId]/release', FINANCE, 'disbursements.releaseHold'],
    ['POST', '/api/donations/disbursement-holds/[disbursementId]/resubmit', FINANCE, 'disbursements.resubmitHold'],
    ['POST', '/api/donations/in-kind/manual/[id]/capital-review', FINANCE, 'inKind.capitalReview("manual")'],
    ['POST', '/api/donations/in-kind/manual/[id]/decision', FINANCE_OR_BOARD, 'inKind.decide("manual")'],
    ['POST', '/api/donations/in-kind/manual/[id]/donor-email', FINANCE, 'inKind.donorEmail("manual")'],
    ['POST', '/api/donations/in-kind/manual/[id]/set-depreciation-cycle', FINANCE, 'inKind.setDepreciationCycle("manual")'],
    ['POST', '/api/donations/in-kind/receipt/[id]/capital-review', FINANCE, 'inKind.capitalReview("receipt")'],
    ['POST', '/api/donations/in-kind/receipt/[id]/decision', FINANCE_OR_BOARD, 'inKind.decide("receipt")'],
    ['POST', '/api/donations/in-kind/receipt/[id]/donor-email', FINANCE, 'inKind.donorEmail("receipt")'],
    ['POST', '/api/donations/in-kind/receipt/[id]/set-depreciation-cycle', FINANCE, 'inKind.setDepreciationCycle("receipt")'],
    ['POST', '/api/donations/in-kind/receipt/[id]/settle', FINANCE, 'inKind.settleReceipt'],
    ['GET', '/api/donations/settings', FINANCE_OR_BOARD, 'settings.get'],
    ['PATCH', '/api/donations/settings', FINANCE_OR_BOARD, {
        finance: 'settings.update({"isFinance":true,"isBoard":false})',
        board: 'settings.update({"isFinance":false,"isBoard":true})',
    }],
    ['GET', '/api/donations/transactions', FINANCE_OR_BOARD, 'transactions.list'],
    ['GET', '/api/donations/transactions/unassigned', FINANCE_OR_BOARD, 'transactions.unassigned'],
    ['GET', '/api/donations/transactions/[id]', FINANCE_OR_BOARD, 'transactions.detail'],
    ['PATCH', '/api/donations/transactions/[id]/organizational-level', FINANCE, 'transactions.markOrganizationalLevel'],
    ['PATCH', '/api/donations/transactions/[id]/owner', FINANCE, 'transactions.assignOwner'],
    ['GET', '/api/donations/uploaded-files', FINANCE_OR_BOARD, 'uploads.list'],
    ['POST', '/api/donations/uploaded-files', FINANCE, 'uploads.upload'],
    ['GET', '/api/donations/uploaded-files/[id]/blob', FINANCE_OR_BOARD, 'uploads.download'],
    ['DELETE', '/api/donations/uploaded-files/[id]/blob', FINANCE, 'uploads.deleteBlob'],

    // Income: finance and the Board read; finance reconciles.
    ['GET', '/api/income/items', FINANCE_OR_BOARD, 'listItems'],
    ['PUT', '/api/income/items/[variantId]/category', FINANCE, 'setItemCategory'],
    ['DELETE', '/api/income/items/[variantId]/category', FINANCE, 'clearItemCategory'],
    ['GET', '/api/income/payouts', FINANCE_OR_BOARD, 'listPayouts'],
    ['GET', '/api/income/payouts/[gid]', FINANCE_OR_BOARD, 'getPayout'],
    ['GET', '/api/income/qb-exclusions', FINANCE_OR_BOARD, 'listExclusions'],
    ['POST', '/api/income/qb-exclusions', FINANCE, 'excludeDeposit'],
    ['GET', '/api/income/reconciliation', FINANCE_OR_BOARD, 'listReconciliation'],
    ['GET', '/api/income/reconciliation/count', FINANCE_OR_BOARD, 'countReconciliation'],
    ['POST', '/api/income/reconciliation/run', FINANCE, 'run'],
    ['GET', '/api/income/reconciliation/[id]/candidates', FINANCE, 'candidates'],
    ['POST', '/api/income/reconciliation/[id]/resolve', FINANCE, 'resolve'],

    // Receiving: finance and the Board read beside the inventory manager, who acts; the Board may also close out a failed apply.
    ['GET', '/api/workflow-mapping/audit-log', RECEIVING_READER, 'auditLog'],
    ['GET', '/api/workflow-mapping/non-inventory-vendors', RECEIVING_READER, 'nonInventoryVendors'],
    ['DELETE', '/api/workflow-mapping/non-inventory-vendors/[id]', INVENTORY_MANAGER, 'removeNonInventoryVendor'],
    ['GET', '/api/workflow-mapping/provisional-parts', INVENTORY_MANAGER, 'provisionalParts'],
    ['GET', '/api/workflow-mapping/receipts', RECEIVING_READER, 'listReceipts'],
    ['GET', '/api/workflow-mapping/receipts/counts', RECEIVING_READER, 'receiptCounts'],
    ['GET', '/api/workflow-mapping/receipts/[id]', RECEIVING_READER, 'receiptDetail'],
    ['POST', '/api/workflow-mapping/receipts/[id]/apply', INVENTORY_MANAGER, 'apply'],
    ['POST', '/api/workflow-mapping/receipts/[id]/close-out', CLOSE_OUT, 'closeOut'],
    ['POST', '/api/workflow-mapping/receipts/[id]/lines/[lineStatusId]/associate', INVENTORY_MANAGER, 'associate'],
    ['POST', '/api/workflow-mapping/receipts/[id]/lines/[lineStatusId]/non-inventory', INVENTORY_MANAGER, 'nonInventory'],
    ['POST', '/api/workflow-mapping/receipts/[id]/lines/[lineStatusId]/propose', INVENTORY_MANAGER, 'propose'],
    ['POST', '/api/workflow-mapping/receipts/[id]/non-inventory-vendor', INVENTORY_MANAGER, 'markNonInventoryVendor'],
    ['POST', '/api/workflow-mapping/receipts/[id]/proceed', INVENTORY_MANAGER, 'proceed'],
    ['POST', '/api/workflow-mapping/receipts/[id]/retry-apply', INVENTORY_MANAGER, 'retryApply'],
    ['POST', '/api/workflow-mapping/receipts/[id]/run-matching', INVENTORY_MANAGER, 'runMatching'],
];

/** The routes served through fileHandler(), whose library handler returns a stored file. */
const FILE_ROUTES = ['GET /api/receipts/[id]/file', 'GET /api/donations/uploaded-files/[id]/blob'];

type Route = (req: NextRequestType, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const loadRoute = (path: string): Promise<Partial<Record<Verb, Route>>> => import(`./${path.slice('/api/'.length)}/route`);

/** The library handler this caller's request ran, or the status it was refused with. */
async function outcome(verb: Verb, path: string, user: { id: number } | null): Promise<string | number> {
    const route = (await loadRoute(path))[verb];
    if (!route) return `no ${verb} export`;
    jest.mocked(getServerSession).mockResolvedValue(user && { user, expires: '2099-01-01T00:00:00.000Z' });
    mockReached.length = 0;
    const params = Object.fromEntries([...path.matchAll(/\[(\w+)\]/g)].map(([, name]) => [name, '1']));
    const req = new NextRequest(`http://localhost${path.replace(/\[\w+\]/g, '1')}`, { method: verb });
    const { status } = await route(req, { params: Promise.resolve(params) });
    const ran = mockReached.join(' then ');
    if (status === 200) return ran;
    return ran ? `${ran}, then answered ${status}` : status;
}

beforeEach(() => {
    mockReply = {};
});

describe('each library route reaches its handler for the callers it admits, and no one else', () => {
    it.each(WIRING)('%s %s', async (verb, path, admitted, reaches) => {
        if (FILE_ROUTES.includes(`${verb} ${path}`)) {
            mockReply = { row: { id: 1, uploadedByUserId: 5, fileBlob: new Uint8Array([1]) }, contentType: 'text/plain' };
        }
        const outcomes: Record<string, string | number> = { signedOut: await outcome(verb, path, null) };
        const expected: Record<string, string | number | undefined> = { signedOut: 401 };
        for (const caller of ALL_CALLERS) {
            outcomes[caller] = await outcome(verb, path, CALLERS[caller]);
            expected[caller] = !admitted.includes(caller) ? 403 : typeof reaches === 'string' ? reaches : reaches[caller];
        }
        expect(outcomes).toEqual(expected);
    });
});

describe('each library route file exports only the verbs listed for it', () => {
    it.each([...new Set(WIRING.map(([, path]) => path))])('%s', async (path) => {
        const route = await loadRoute(path);
        expect(VERBS.filter((verb) => verb in route)).toEqual(
            VERBS.filter((verb) => WIRING.some(([v, p]) => v === verb && p === path)),
        );
    });
});
