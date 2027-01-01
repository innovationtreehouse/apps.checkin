/**
 * @jest-environment node
 */
/**
 * The scope oracles under src/security/__tests__/ are the per-model assertions
 * of what each role may see. Nothing else pins that they exist.
 *
 * security-boundary-isolation.yml deliberately does NOT treat them as boundary
 * files, because a decommission has to update its own oracle. So an oracle can
 * ride along inside an ordinary feature PR, and a deleted test is invisible to a
 * green run. CODEOWNERS forces a security owner onto the review, but that is a
 * human reading a large diff, which is the failure isolation exists to stop.
 *
 * So the set is pinned here. Adding an oracle costs one line and makes a
 * reviewer see the new file; removing one has to be written down on purpose.
 *
 * This file cannot pin itself — a deleted test cannot fail — so its own
 * existence is asserted by security-boundary-isolation.yml, which runs on every
 * PR into main whether or not the Jest suite does.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ORACLE_DIR = path.join(__dirname, '..', '..', 'src', 'security', '__tests__');

// Each entry is a model or route whose visibility nothing else asserts.
const ORACLES = [
    'active-visitors-tombstone.test.ts',
    'agreement-minimum-route.test.ts',
    'agreement-version-strip.test.ts',
    'budget-owner-strip.test.ts',
    'caller-context-integer-id.test.ts',
    'caller-context-no-id.integration.test.ts',
    'catalog-review-queue-admission.test.ts',
    'check-started-strip.test.ts',
    'classification-sources.test.ts',
    'cron-secret-authorize.test.ts',
    'donation-routes.test.ts',
    'donation-strip.test.ts',
    'eligible-candidate-strip.test.ts',
    'email-template-routes.test.ts',
    'emergency-contact-program-scope.test.ts',
    'event-page-strip.test.ts',
    'expense-card-charge-routes.test.ts',
    'expense-finance-queue-routes.test.ts',
    'expense-line-actions-routes.test.ts',
    'expense-ownership-map-route.test.ts',
    'expense-reimbursee-vendor-routes.test.ts',
    'expense-strip.test.ts',
    'expense-test-data-route.test.ts',
    'facility-safety-reads.test.ts',
    'facility-visits-route.test.ts',
    'file-route-id-segment.test.ts',
    'file-route.test.ts',
    'finance-tier.test.ts',
    'hardship-tier-strip.test.ts',
    'hidden-relation-strip.test.ts',
    'finance-program-roster.test.ts',
    'finance-view-marks.test.ts',
    'finance-views-route.test.ts',
    'household-archive-routes.test.ts',
    'household-bg-status-strip.test.ts',
    'household-lead-program-scope.test.ts',
    'household-people-reads.test.ts',
    'household-route-strip.test.ts',
    'impersonatedBy-inertness.test.ts',
    'income-strip.test.ts',
    'intake-reads.test.ts',
    'inventory-strip.test.ts',
    'key-volunteer-strip.test.ts',
    'kiosk-heartbeat-route.test.ts',
    'led-households-roster.test.ts',
    'mail-alias-routes.test.ts',
    'members-export-route.test.ts',
    'member-tier.test.ts',
    'membership-application-strip.test.ts',
    'membership-audit-reads.test.ts',
    'membership-ops-reads.test.ts',
    'membership-payment-routes.test.ts',
    'my-activity-reads.test.ts',
    'notifications-outreach-reads.test.ts',
    'payment-plans-strip.test.ts',
    'private-read-refusals.test.ts',
    'problems-dismiss-route.test.ts',
    'problems-retry-route.test.ts',
    'program-administrator-scope.test.ts',
    'program-participant-payment-method-strip.test.ts',
    'program-participant-pending-since-strip.test.ts',
    'program-roster-age-strip.test.ts',
    'program-scope-withdrawn.test.ts',
    'program-staff-check-strip.test.ts',
    'programs-catalog-read.test.ts',
    'qbo-fault-codes-route.test.ts',
    'receipt-allowance-reset-routes.test.ts',
    'receipt-flow-status-routes.test.ts',
    'receipt-mail-messages-route.test.ts',
    'receipt-mail-replay-route.test.ts',
    'receipt-ocr-switch-routes.test.ts',
    'receipt-public-fields.test.ts',
    'receipt-routes.test.ts',
    'receipt-strip.test.ts',
    'reference-conflict-strip.test.ts',
    'registration-refusals.test.ts',
    'reservation-staffed-route.test.ts',
    'review-queue-strip.test.ts',
    'roles-route.test.ts',
    'roster-token.test.ts',
    'rsvp-program-scope.test.ts',
    'scopeValidators.test.ts',
    'server-error-log.test.ts',
    'settings-org-name-route.test.ts',
    'shop-certifications-strip.test.ts',
    'shop-org-members-strip.test.ts',
    'shopify-read-strip.test.ts',
    'stripper-scalar.test.ts',
    'toolstatus-self-scope.test.ts',
    'trusted-adult-conflicts-strip.test.ts',
    'trusted-adult-queue-strip.test.ts',
    'unconfirmed-stock-strip.test.ts',
    'visit-household-lead-scope.test.ts',
    'visit-program-scope.test.ts',
    'volunteer-roster-strip.test.ts',
    'workflow-provisional-parts-route.test.ts',
    'workflow-strip.test.ts',
] as const;

describe('scope oracle set', () => {
    const present = readdirSync(ORACLE_DIR, { recursive: true, encoding: 'utf8' })
        .map(f => f.split(path.sep).join('/'))
        .filter(f => /\.(test|spec)\.tsx?$/.test(f))
        .sort();

    it('has not lost an oracle', () => {
        // Sorted set equality, so the failure names the missing file rather than
        // a count. A rename reads as one removal plus one addition.
        expect(present).toEqual([...ORACLES].sort());
    });

    // ponytail: presence, not depth — a file gutted to a single assertion still
    // passes. Catches deletion and emptying, which are the invisible edits; a
    // weakened assertion is a diff a reviewer can see. Pin per-oracle assertion
    // counts here if that stops being true.
    it.each(ORACLES)('%s still asserts something', (name) => {
        const src = readFileSync(path.join(ORACLE_DIR, name), 'utf8');
        expect(src).toMatch(/\bexpect\(/);
    });

    // A skipped or focused suite or case passes both checks above while asserting nothing, or silences the rest of its file.
    it.each(ORACLES)('%s skips nothing', (name) => {
        const src = readFileSync(path.join(ORACLE_DIR, name), 'utf8');
        expect(src.match(/\b(?:describe|it|test)\.(?:skip|only)\b|\bx(?:describe|it|test)\b|\bf(?:describe|it)\b/g)).toBeNull();
    });
});
