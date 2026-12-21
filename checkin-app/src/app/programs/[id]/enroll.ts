// Pure helpers for the multi-select household enrollment flow in
// useProgramEnrollment.ts. Kept apart so the money-path logic — 409-as-success
// idempotency, per-member refusal aggregation, and the Shopify cart assembly —
// is unit-testable without rendering the page. The hook imports them; tests in
// __tests__/enroll.test.ts exercise them directly.

export type EnrollOutcome = {
    personId: number;
    ok: boolean;
    status: number;
    error?: string;
    /** The place is already active, so nothing is owed on it. */
    active?: boolean;
};

export type EnrollRefusal = { personId: number; error: string };

/**
 * Fold per-participant POST outcomes into the aggregate the UI acts on.
 *
 * 409 = already enrolled = the desired end state (a re-run after an earlier
 * pass or a resumed checkout), so it counts as enrolled — NOT a refusal. Any
 * other non-ok status is a refusal carrying the server's message. `owedIds` are
 * the enrolled people whose place is not known to be active, so still to pay for.
 */
export function aggregateEnrollOutcomes(outcomes: EnrollOutcome[]): {
    enrolledIds: number[];
    owedIds: number[];
    refused: EnrollRefusal[];
} {
    const enrolledIds: number[] = [];
    const owedIds: number[] = [];
    const refused: EnrollRefusal[] = [];

    for (const o of outcomes) {
        if (o.ok || o.status === 409) {
            enrolledIds.push(o.personId);
            if (!o.active) owedIds.push(o.personId);
            continue;
        }
        refused.push({ personId: o.personId, error: o.error || "Failed to enroll in program." });
    }

    return { enrolledIds, owedIds, refused };
}

/**
 * Build the Shopify cart permalink for an enrolled household.
 *
 * Membership is household-level → every selected member shares ONE variant
 * tier, so we charge qty=N of that single variant and pass all account ids
 * comma-joined. The orders/paid webhook splits CheckMeIn_Account_ID on ',' and
 * activates each (webhooks/shopify/route.ts). Constraint: holds only while one
 * household = one membership tier = one variant.
 *
 * `signature` is the server's checkout signature (POST discount-code); the
 * order activates nobody without it.
 *
 * `discountCode` (single-pool model only — see mintMemberDiscountCode in
 * lib/shopify/discounts.ts) is prepended as `discount=<code>`, mirroring
 * buildMembershipCheckoutUrl's existing discount-code convention.
 */
export function buildShopifyCheckoutUrl(
    storeDomain: string | undefined,
    variantId: string,
    enrolledIds: number[],
    programId: string | number,
    signature: string,
    discountCode?: string | null,
): string {
    const accountIds = enrolledIds.join(',');
    const parts: string[] = [];
    if (discountCode) parts.push(`discount=${encodeURIComponent(discountCode)}`);
    parts.push(`attributes[CheckMeIn_Account_ID]=${accountIds}`);
    parts.push(`attributes[Program_ID]=${programId}`);
    parts.push(`attributes[CheckMeIn_Checkout_Sig]=${encodeURIComponent(signature)}`);
    return `https://${storeDomain}/cart/${variantId}:${enrolledIds.length}?${parts.join('&')}`;
}

export type RepeatPayment = { personId: number; name: string };

/**
 * The selected children already ACTIVE (paid) in this program. Matched per child
 * (personId), so a sibling already paid never flags a new sibling. PENDING is not
 * flagged: resuming an abandoned checkout is the normal path. The page warns on
 * these and lets the family continue: flag, don't prevent.
 */
export function findRepeatPayments(
    selectedIds: number[],
    rows: { personId: number; status?: string; person?: { name: string | null } }[],
    nameOf: (personId: number) => string | null | undefined,
): RepeatPayment[] {
    return selectedIds.flatMap((personId) => {
        const row = rows.find((r) => r.personId === personId && r.status === 'ACTIVE');
        if (!row) return [];
        return [{ personId, name: nameOf(personId) || row.person?.name || 'This participant' }];
    });
}
