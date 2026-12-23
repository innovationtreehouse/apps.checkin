/**
 * Client gate ↔ server Authorize token pairs. Each library's
 * nav entries, pages and count providers decide visibility with a client
 * predicate; the routes behind them admit with a token resolved in
 * security/access-resolvers.ts. gateEquality.test.ts asserts each pair admits
 * the same GATE_PERSONAS. A new library adds one line to GATE_PAIRS.
 */
import type { TodoCounts } from '@/lib/nav/todoCounts';
import { PAGES } from '@/components/pageRegistry';
import type { NavSection } from '@/lib/nav/types';
import { linkGate } from '@/lib/nav/gates';
import { DONATIONS } from '@/lib/nav/sections/donations';
import { FINANCE } from '@/lib/nav/sections/finance';
import { INVENTORY } from '@/lib/nav/sections/inventory';
import { MY_RECEIPTS } from '@/lib/nav/sections/myReceipts';
import { PROGRAMS_I_LEAD } from '@/lib/nav/sections/programsILead';
import { REVENUE_OPS } from '@/lib/nav/sections/revenueOps';
import { SETTINGS } from '@/lib/nav/sections/settings';
import { canSeeCatalog, canSubmitReceipts } from '@/lib/volunteer';
import { LIBRARY_COUNT_PROVIDERS } from '@/lib/navLibraryCounts';
import { LIBRARY_KEYS, type LibraryKey } from '@/lib/libraryRelease';
import { ORG_DOMAIN } from '@/lib/config';
import { getRoute, type Authorize } from '@/security/core';
import '@/security/registry';
import type { AuthenticatedUser } from '@/types/auth';

const base: AuthenticatedUser = {
    id: 0,
    email: 'person@example.test',
    isSysadmin: false,
    isBoardMember: false,
    isKeyholder: false,
    isBackgroundCheckReviewer: false,
    isOperations: false,
    isInventoryManager: false,
    isFinance: false,
    programsLed: [],
    householdId: 7,
};

const staff = { hd: ORG_DOMAIN, emailVerified: true, email: `staff@${ORG_DOMAIN}` };

/** Persona name → session claims. A persona's id is its index + 1. */
const PERSONA_CLAIMS = {
    noClaims: {},
    adult: { ageBand: 'adult' },
    youth: { ageBand: 'youth' },
    activeAdult: { ageBand: 'adult', isActiveOrgMember: true },
    leadActiveAdult: { ageBand: 'adult', isActiveOrgMember: true, programsLed: [1] },
    leadActiveYouth: { ageBand: 'youth', isActiveOrgMember: true, programsLed: [1] },
    leadInactiveAdult: { ageBand: 'adult', programsLed: [1] },
    programVolunteerActiveAdult: { ageBand: 'adult', isActiveOrgMember: true, isProgramVolunteer: true },
    programVolunteerInactiveAdult: { ageBand: 'adult', isProgramVolunteer: true },
    volunteerFamilyActiveYouth: { ageBand: 'youth', isActiveOrgMember: true, isVolunteerFamily: true },
    volunteerFamilyActiveAdult: { ageBand: 'adult', isActiveOrgMember: true, isVolunteerFamily: true },
    staffAccount: staff,
    staffDomainUnverified: { ...staff, emailVerified: false },
    staffHdOffDomainEmail: { ...staff, email: 'persona@example.test' },
    // A bucket treasurer has no session claim; the server reads it from the bucket-approver lookup.
    treasurer: { ageBand: 'adult' },
    sysadmin: { isSysadmin: true },
    board: { isBoardMember: true },
    finance: { isFinance: true },
    inventoryManager: { isInventoryManager: true },
    keyholder: { isKeyholder: true },
    operations: { isOperations: true },
    bgReviewer: { isBackgroundCheckReviewer: true },
    everyFlag: {
        isSysadmin: true, isBoardMember: true, isKeyholder: true, isBackgroundCheckReviewer: true,
        isOperations: true, isInventoryManager: true, isFinance: true, programsLed: [1],
    },
} satisfies Record<string, Partial<AuthenticatedUser>>;

export type PersonaName = keyof typeof PERSONA_CLAIMS;

export const GATE_PERSONAS: Array<[PersonaName, AuthenticatedUser]> = Object.entries(PERSONA_CLAIMS).map(
    ([name, claims], i) => [name as PersonaName, { ...base, ...claims, id: i + 1 }],
);

/** Persona ids the stubbed bucket-approver lookup finds a bucket for: the treasurer and every program leader. */
export const APPROVER_IDS = new Set(
    GATE_PERSONAS.filter(([n, u]) => n === 'treasurer' || (u.programsLed?.length ?? 0) > 0).map(([, u]) => u.id),
);

/** The nav payload as todo-counts builds it for this viewer, every library released. */
export function countsFor(user: AuthenticatedUser): TodoCounts {
    return {
        member: { household: [], programs: [], programsAwaitingFinance: 0 },
        building: 0,
        buildingHousehold: 0,
        buildingReachable: true,
        activePrograms: 0,
        releasedLibraries: [...LIBRARY_KEYS],
        // The expense provider's approver signal, from the same stubbed directory as the server's.
        libraries: { expense: { approver: APPROVER_IDS.has(user.id) ? 1 : 0 } },
        lead: user.programsLed?.length
            ? { programs: user.programsLed.map((id) => ({ id, name: `p${id}`, totalEnrolled: 0, unpaid: 0, reserved: 0, pending: [], upcoming: [] })) }
            : undefined,
    };
}

type ClientGate = (user: AuthenticatedUser) => boolean;

/** The registered count provider's own `visible` for `library`. */
const counts = (library: LibraryKey): ClientGate => {
    const provider = LIBRARY_COUNT_PROVIDERS.find((p) => p.library === library);
    if (!provider) throw new Error(`${library} has no count provider`);
    return provider.visible;
};

/** A signed-in viewer's pageRegistry visibility for `href`. */
const page = (href: string): ClientGate => {
    const entry = PAGES.find((p) => p.href === href);
    if (!entry) throw new Error(`${href} is not in pageRegistry PAGES`);
    return (user) => entry.visible(user, countsFor(user));
};

/** A registered route's own Authorize, read from the registry so the pair cannot drift from it. */
const routeToken = (endpoint: string): Authorize => {
    const route = getRoute(endpoint);
    if (!route) throw new Error(`${endpoint} is not registered`);
    return route.authorize;
};

/** A section tab's gate for `href`, with every library released. */
const tab = (section: NavSection, href: string): ClientGate => {
    const gate = linkGate(section, href);
    return (user) => gate(user, countsFor(user));
};

export type GatePair = {
    name: string;
    client: ClientGate;
    token: Authorize;
    /** Personas the two sides deliberately disagree on. Each use carries a comment saying why. */
    differsFor?: readonly PersonaName[];
};

/**
 * Count providers pair as `counts:<library>`; gateEquality fails on a provider with no pair.
 * A red-pill provider pairs with the route that acts on what it counts.
 */
export const GATE_PAIRS: GatePair[] = [
    { name: 'volunteer canSeeCatalog', client: canSeeCatalog, token: 'catalog-viewer' },
    { name: 'page /catalog', client: page('/catalog'), token: 'catalog-viewer' },
    { name: 'page /inventory/org-items', client: page('/inventory/org-items'), token: 'catalog-viewer' },
    { name: 'tab /inventory/receive-queue', client: tab(INVENTORY, '/inventory/receive-queue'), token: routeToken('GET /api/inventory/receive-queue') },
    { name: 'page /inventory/receive-queue', client: page('/inventory/receive-queue'), token: routeToken('GET /api/inventory/receive-queue') },
    { name: 'sub-tab /inventory/inventory-log', client: tab(INVENTORY, '/inventory/inventory-log'), token: routeToken('GET /api/inventory/inventory-log') },
    { name: 'page /inventory/inventory-log', client: page('/inventory/inventory-log'), token: routeToken('GET /api/inventory/inventory-log') },
    { name: 'sub-tab /inventory/inventory-log applies route', client: tab(INVENTORY, '/inventory/inventory-log'), token: routeToken('GET /api/inventory/received-inventory-deltas') },
    { name: 'page /inventory/inventory-log applies route', client: page('/inventory/inventory-log'), token: routeToken('GET /api/inventory/received-inventory-deltas') },
    { name: 'page /inventory/merge-conflicts', client: page('/inventory/merge-conflicts'), token: 'inventory-manager' },
    { name: 'tab /inventory/unlocated', client: tab(INVENTORY, '/inventory/unlocated'), token: 'inventory-manager' },
    { name: 'page /inventory/unlocated', client: page('/inventory/unlocated'), token: 'inventory-manager' },
    { name: 'counts:catalog', client: counts('catalog'), token: routeToken('POST /api/catalog/provisional-items/[id]/approve') },
    { name: 'counts:local-inventory', client: counts('local-inventory'), token: routeToken('POST /api/inventory/receive-queue/[id]/fulfill') },
    { name: 'tab /inventory/receiving', client: tab(INVENTORY, '/inventory/receiving'), token: routeToken('GET /api/workflow-mapping/receipts') },
    { name: 'page /inventory/receiving', client: page('/inventory/receiving'), token: routeToken('GET /api/workflow-mapping/receipts') },
    { name: 'tab /inventory/receiving counts route', client: tab(INVENTORY, '/inventory/receiving'), token: routeToken('GET /api/workflow-mapping/receipts/counts') },
    { name: 'counts:workflow-mapping', client: counts('workflow-mapping'), token: routeToken('POST /api/workflow-mapping/receipts/[id]/apply') },
    { name: 'Finance section', client: (u) => FINANCE.visible(u, null), token: 'finance-or-board' },
    { name: 'page /settings/finance', client: page('/settings/finance'), token: 'finance-or-board' },
    { name: 'page /budgets', client: page('/budgets'), token: 'finance-or-board' },
    { name: 'tab /income', client: tab(REVENUE_OPS, '/income'), token: routeToken('GET /api/income/items') },
    { name: 'page /income', client: page('/income'), token: routeToken('GET /api/income/items') },
    { name: 'sub-tab /income/payouts', client: tab(REVENUE_OPS, '/income/payouts'), token: routeToken('GET /api/income/payouts') },
    { name: 'sub-tab /income/reconciliation', client: tab(REVENUE_OPS, '/income/reconciliation'), token: routeToken('GET /api/income/reconciliation') },
    { name: 'sub-tab /income/reconciliation count route', client: tab(REVENUE_OPS, '/income/reconciliation'), token: routeToken('GET /api/income/reconciliation/count') },
    { name: 'counts:income', client: counts('income'), token: routeToken('POST /api/income/reconciliation/[id]/resolve') },
    { name: 'page /donations', client: page('/donations'), token: 'finance-or-board' },
    {
        name: 'page /programs-i-lead/expense-approvals',
        client: page('/programs-i-lead/expense-approvals'),
        token: 'expense-approver',
        // FINANCE and BOARD approve from Finance, not Programs I Lead.
        differsFor: ['board', 'finance'],
    },
    { name: 'volunteer canSubmitReceipts', client: canSubmitReceipts, token: 'receipt-submitter' },
    { name: 'page /receipts', client: page('/receipts'), token: 'receipt-submitter' },
    { name: 'page /finance/review', client: page('/finance/review'), token: 'finance-or-board' },
    {
        name: 'tab /receipt-flow',
        client: tab(FINANCE, '/receipt-flow'),
        token: routeToken('GET /api/receipt-flow/status'),
        // The Finance tab shows to finance and the Board alone; the page and its route also admit an inventory manager.
        differsFor: ['inventoryManager'],
    },
    { name: 'page /receipt-flow', client: page('/receipt-flow'), token: routeToken('GET /api/receipt-flow/status') },
    {
        name: 'counts:receipt',
        client: counts('receipt'),
        token: 'receipt-submitter',
        // Also reports To confirm to any adult who may be named as reimbursee, whatever their membership
        // or role; the confirmation routes admit any signed-in person and the library decides.
        differsFor: ['adult', 'leadInactiveAdult', 'programVolunteerInactiveAdult', 'treasurer'],
    },
    // The provider runs for every signed-in viewer; the approver rule it reports is paired on the page above.
    { name: 'counts:expense', client: counts('expense'), token: 'authenticated' },
    { name: 'counts:bulk-donation', client: counts('bulk-donation'), token: routeToken('PATCH /api/donations/transactions/[id]/owner') },
    { name: 'sub-tab /catalog/items', client: tab(INVENTORY, '/catalog/items'), token: routeToken('GET /api/catalog/items') },
    { name: 'sub-tab /catalog/categories', client: tab(INVENTORY, '/catalog/categories'), token: routeToken('GET /api/catalog/categories') },
    // Any catalog viewer reads learned references; the tab is for the manager who archives them.
    { name: 'sub-tab /catalog/learned-references', client: tab(INVENTORY, '/catalog/learned-references'), token: routeToken('POST /api/catalog/item-references/[id]/archive') },
    { name: 'sub-tab /catalog/provisional-items', client: tab(INVENTORY, '/catalog/provisional-items'), token: routeToken('GET /api/catalog/provisional-items') },
    { name: 'sub-tab /catalog/item-reference-proposals', client: tab(INVENTORY, '/catalog/item-reference-proposals'), token: routeToken('GET /api/catalog/proposals/item-references') },
    { name: 'sub-tab /catalog/reference-conflicts', client: tab(INVENTORY, '/catalog/reference-conflicts'), token: routeToken('GET /api/catalog/reference-conflicts') },
    { name: 'sub-tab /catalog/conversion-challenges', client: tab(INVENTORY, '/catalog/conversion-challenges'), token: routeToken('GET /api/catalog/conversion-challenges') },
    { name: 'sub-tab /inventory/locations', client: tab(INVENTORY, '/inventory/locations'), token: routeToken('GET /api/inventory/locations') },
    { name: 'sub-tab /inventory/provisional-items', client: tab(INVENTORY, '/inventory/provisional-items'), token: routeToken('GET /api/inventory/provisional-items') },
    { name: 'sub-tab /inventory/org-events', client: tab(INVENTORY, '/inventory/org-events'), token: routeToken('GET /api/inventory/received-org-events') },
    { name: 'sub-tab /donations/uploads', client: tab(DONATIONS, '/donations/uploads'), token: routeToken('GET /api/donations/uploaded-files') },
    { name: 'sub-tab /donations/transactions', client: tab(DONATIONS, '/donations/transactions'), token: routeToken('GET /api/donations/transactions') },
    { name: 'sub-tab /donations/unassigned', client: tab(DONATIONS, '/donations/unassigned'), token: routeToken('GET /api/donations/transactions/unassigned') },
    { name: 'sub-tab /donations/holds', client: tab(DONATIONS, '/donations/holds'), token: routeToken('GET /api/donations/disbursement-holds') },
    { name: 'sub-tab /donations/events', client: tab(DONATIONS, '/donations/events'), token: routeToken('GET /api/donations/disbursement-events') },
    { name: 'sub-tab /donations/comment-rules', client: tab(DONATIONS, '/donations/comment-rules'), token: routeToken('GET /api/donations/comment-rules') },
    { name: 'sub-tab /donations/account-map', client: tab(DONATIONS, '/donations/account-map'), token: routeToken('GET /api/donations/account-map') },
    { name: 'sub-tab /donations/in-kind', client: tab(DONATIONS, '/donations/in-kind'), token: routeToken('GET /api/donations/in-kind/queue') },
    { name: 'sub-tab /donations/in-kind-gifts', client: tab(DONATIONS, '/donations/in-kind-gifts'), token: routeToken('GET /api/donations/in-kind/manual') },
    {
        name: 'tab /programs-i-lead/in-kind-gifts',
        client: tab(PROGRAMS_I_LEAD, '/programs-i-lead/in-kind-gifts'),
        token: routeToken('GET /api/donations/in-kind/by-bucket'),
        // FINANCE and BOARD read every gift from Donations, not Programs I Lead.
        differsFor: ['board', 'finance'],
    },
    {
        name: 'tab /expense/expenses',
        client: tab(FINANCE, '/expense/expenses'),
        token: routeToken('GET /api/expense/expenses'),
        // A bucket approver reads their own buckets' expenses from Programs I Lead, not Finance.
        differsFor: ['leadActiveAdult', 'leadActiveYouth', 'leadInactiveAdult', 'treasurer'],
    },
    { name: 'tab /expense/account-mapping', client: tab(FINANCE, '/expense/account-mapping'), token: routeToken('GET /api/expense/account-mapping') },
    { name: 'tab /expense/qb-accounts', client: tab(FINANCE, '/expense/qb-accounts'), token: routeToken('GET /api/expense/qb-accounts') },
    { name: 'tab /expense/ownership-map', client: tab(FINANCE, '/expense/ownership-map'), token: routeToken('GET /api/expense/ownership-map') },
    {
        name: 'tab /expense/capital-seed',
        client: tab(FINANCE, '/expense/capital-seed'),
        token: routeToken('POST /api/expense/capital-assets/seed'),
        // The tab shows to the whole Finance section; only FINANCE may seed.
        differsFor: ['board'],
    },
    { name: 'tab /books-map', client: tab(FINANCE, '/books-map'), token: routeToken('GET /api/books-map') },
    { name: 'tab /receipts/mail', client: tab(FINANCE, '/receipts/mail'), token: routeToken('GET /api/receipts/mail-items') },
    { name: 'tab /receipts/all', client: tab(FINANCE, '/receipts/all'), token: routeToken('GET /api/receipts') },
    { name: 'tab /receipts/settings', client: tab(FINANCE, '/receipts/settings'), token: routeToken('GET /api/receipts/settings') },
    { name: 'tab /finance/mail-aliases', client: tab(FINANCE, '/finance/mail-aliases'), token: routeToken('GET /api/finance/mail-aliases') },
    { name: 'sub-tab /income/items', client: tab(REVENUE_OPS, '/income/items'), token: routeToken('GET /api/income/items') },
    { name: 'sub-tab /income/exclusions', client: tab(REVENUE_OPS, '/income/exclusions'), token: routeToken('GET /api/income/qb-exclusions') },
    { name: 'sub-tab /income/settings', client: tab(REVENUE_OPS, '/income/settings'), token: routeToken('GET /api/income/settings') },
    { name: 'tab /receipts/upload', client: tab(MY_RECEIPTS, '/receipts/upload'), token: routeToken('POST /api/receipts/upload') },
    {
        name: 'tab /receipts/confirm',
        client: tab(MY_RECEIPTS, '/receipts/confirm'),
        token: routeToken('GET /api/receipts/confirmations'),
        // The tab shows to adults and the Board; the confirmation routes admit any signed-in person and the library decides.
        differsFor: [
            'bgReviewer', 'finance', 'inventoryManager', 'keyholder', 'leadActiveYouth', 'noClaims', 'operations',
            'staffAccount', 'staffDomainUnverified', 'staffHdOffDomainEmail', 'sysadmin', 'volunteerFamilyActiveYouth', 'youth',
        ],
    },
    // Every receipt submitter reads the switch; the tab is for those who turn it off and on.
    { name: 'tab /settings/receipt-reading', client: tab(SETTINGS, '/settings/receipt-reading'), token: routeToken('PUT /api/receipts/settings/ocr') },
];
