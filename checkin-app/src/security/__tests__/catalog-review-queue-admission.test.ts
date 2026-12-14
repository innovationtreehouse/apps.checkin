/**
 * @jest-environment node
 *
 * The catalog review queues, and filing into them, are INVENTORY_MANAGER-only;
 * finished catalog data stays open to every catalog viewer.
 */
import { getRoute, type OrderedViewEntry } from '@/security/core';
import '@/security/registry';

const REVIEW_QUEUE_READS = [
    'GET /api/catalog/proposals/item-references',
    'GET /api/catalog/provisional-items',
    'GET /api/catalog/reference-conflicts',
    'GET /api/catalog/conversion-challenges',
];

const REVIEW_QUEUE_FILINGS = [
    'POST /api/catalog/conversion-challenges',
];

const FINISHED_CATALOG_READS = [
    'GET /api/catalog/categories',
    'GET /api/catalog/subcategories',
    'GET /api/catalog/items',
    'GET /api/catalog/items/count',
    'GET /api/catalog/items/[gtin13]',
    'GET /api/catalog/item-references',
    'GET /api/catalog/audit',
];

// The manager reads internal catalog fields; any other catalog viewer reads public ones alone.
const MANAGER_VIEW: readonly OrderedViewEntry[] = [['isInventoryManager', ['everyones:internal', 'public']]];
const VIEWER_VIEW: readonly OrderedViewEntry[] = [...MANAGER_VIEW, ['authenticated', ['public']]];

describe('catalog read admission', () => {
    it.each(REVIEW_QUEUE_READS)('%s admits INVENTORY_MANAGER only', (endpoint) => {
        const spec = getRoute(endpoint);
        expect(spec?.authorize).toBe('inventory-manager');
        expect(spec?.orderedView).toEqual(MANAGER_VIEW);
    });

    it.each(REVIEW_QUEUE_FILINGS)('%s admits INVENTORY_MANAGER only', (endpoint) => {
        const spec = getRoute(endpoint);
        expect(spec?.authorize).toBe('inventory-manager');
        expect(spec?.orderedView).toEqual(MANAGER_VIEW);
        expect(spec?.returns).toEqual(['ConversionChallenge']);
    });

    it.each(FINISHED_CATALOG_READS)('%s admits any catalog viewer', (endpoint) => {
        const spec = getRoute(endpoint);
        expect(spec?.authorize).toBe('catalog-viewer');
        expect(spec?.orderedView).toEqual(VIEWER_VIEW);
    });
});
