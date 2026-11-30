/**
 * @jest-environment node
 */
/**
 * Every client gate in GATE_PAIRS admits exactly the personas its server token
 * admits, apart from the pair's listed differsFor. No DB: the
 * bucket-approver lookup is stubbed to find APPROVER_IDS only.
 */
import { bucketsApprovedBy } from '@/lib/finance/bucketApprovers';
import { LIBRARY_COUNT_PROVIDERS } from '@/lib/navLibraryCounts';
import { resolveAccess, type CallerContext } from '@/security/access-resolvers';
import { APPROVER_IDS, GATE_PAIRS, GATE_PERSONAS } from './gatePairs';
import { navSections } from '../../test-support/navPages';

jest.mock('@/lib/finance/bucketApprovers', () => ({ bucketsApprovedBy: jest.fn() }));

/**
 * Library tabs no pair covers yet. A new library tab adds a pair naming its href, or joins this
 * list on purpose; pairing one removes it from here.
 */
const UNPAIRED_LIBRARY_TABS = [
    '/books-map',
    '/catalog/categories',
    '/catalog/conversion-challenges',
    '/catalog/item-reference-proposals',
    '/catalog/items',
    '/catalog/learned-references',
    '/catalog/provisional-items',
    '/catalog/reference-conflicts',
    '/donations/account-map',
    '/donations/comment-rules',
    '/donations/events',
    '/donations/holds',
    '/donations/in-kind',
    '/donations/in-kind-gifts',
    '/donations/transactions',
    '/donations/unassigned',
    '/donations/uploads',
    '/expense/account-mapping',
    '/expense/capital-seed',
    '/expense/expenses',
    '/expense/ownership-map',
    '/expense/qb-accounts',
    '/finance/mail-aliases',
    '/income/exclusions',
    '/income/items',
    '/income/settings',
    '/inventory/locations',
    '/inventory/org-events',
    '/inventory/provisional-items',
    '/programs-i-lead/in-kind-gifts',
    '/receipts/confirm',
    '/receipts/mail',
    '/receipts/settings',
    '/receipts/upload',
    '/settings/receipt-reading',
];

/** Every nav tab and sub-tab a library owns, across all section descriptors. */
function libraryTabHrefs(): string[] {
    const hrefs = new Set<string>();
    for (const section of navSections()) {
        for (const link of section.links) {
            if (link.library) hrefs.add(link.href);
            for (const sub of link.subLinks ?? []) if (sub.library ?? link.library) hrefs.add(sub.href);
        }
    }
    return [...hrefs].sort();
}

const emptyContext = (): CallerContext => ({
    isKeyholder: false,
    isKiosk: false,
    programsLed: new Set(),
    programsCoreVolIn: new Set(),
    participantIdsInScopePrograms: new Set(),
    householdIdsInScopePrograms: new Set(),
    eventIdsInScopePrograms: new Set(),
    activeVisitorIds: new Set(),
    ledHouseholdMemberIds: new Set(),
});

beforeEach(() => {
    jest.mocked(bucketsApprovedBy).mockImplementation(async (personId) => (APPROVER_IDS.has(personId) ? [1] : []));
});

describe('client gate ↔ server token equality', () => {
    test.each(GATE_PAIRS.map((p) => [p.name, p] as const))('%s', async (_name, pair) => {
        const differs: string[] = [];
        for (const [name, user] of GATE_PERSONAS) {
            const server = (await resolveAccess(pair.token, { auth: { type: 'session', user }, params: {}, callerContext: emptyContext() })).allowed;
            if (pair.client(user) !== server) differs.push(name);
        }
        expect(differs.sort()).toEqual([...(pair.differsFor ?? [])].sort());
    });

    test('pair names are unique', () => {
        const names = GATE_PAIRS.map((p) => p.name);
        expect(names).toEqual([...new Set(names)]);
    });

    test('every library tab has a pair naming its href, or is listed unpaired', () => {
        const paired = new Set(GATE_PAIRS.map((p) => p.name.split(' ')[1]));
        const unpaired = libraryTabHrefs().filter((href) => !paired.has(href));
        expect(unpaired).toEqual([...UNPAIRED_LIBRARY_TABS].sort());
    });

    test('every count provider has a counts:<library> pair over its own visible', () => {
        for (const provider of LIBRARY_COUNT_PROVIDERS) {
            const pair = GATE_PAIRS.find((p) => p.name === `counts:${provider.library}`);
            expect([provider.library, pair?.client]).toEqual([provider.library, provider.visible]);
        }
    });
});
