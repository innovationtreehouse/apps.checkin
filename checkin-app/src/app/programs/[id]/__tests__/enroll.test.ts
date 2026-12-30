import { aggregateEnrollOutcomes, buildShopifyCheckoutUrl, findRepeatPayments, type EnrollOutcome } from '../enroll';

describe('aggregateEnrollOutcomes', () => {
    it('collects every ok participant as enrolled with no refusals', () => {
        const outcomes: EnrollOutcome[] = [
            { personId: 1, ok: true, status: 200 },
            { personId: 2, ok: true, status: 200 },
        ];
        const r = aggregateEnrollOutcomes(outcomes);
        expect(r.enrolledIds).toEqual([1, 2]);
        expect(r.refused).toEqual([]);
    });

    // 409-as-success: a member already claimed comes back 409 on a re-run and
    // must stay enrolled, not surface a spurious "already enrolled" error.
    it('treats 409 (already enrolled) as enrolled, not a refusal', () => {
        const outcomes: EnrollOutcome[] = [
            { personId: 1, ok: false, status: 409, error: 'Participant is already enrolled in this program.' },
            { personId: 2, ok: true, status: 200 },
        ];
        const r = aggregateEnrollOutcomes(outcomes);
        expect(r.enrolledIds).toEqual([1, 2]);
        expect(r.refused).toEqual([]);
    });

    // Partial failure: one member enrolls, one fails — the success is kept and
    // only the real failure is aggregated.
    it('aggregates per-member refusals while keeping the successes', () => {
        const outcomes: EnrollOutcome[] = [
            { personId: 1, ok: true, status: 200 },
            { personId: 2, ok: false, status: 400, error: 'Program has reached maximum capacity.' },
            { personId: 3, ok: false, status: 400, error: 'Participant must be at least 18 years old.' },
        ];
        const r = aggregateEnrollOutcomes(outcomes);
        expect(r.enrolledIds).toEqual([1]);
        expect(r.refused).toEqual([
            { personId: 2, error: 'Program has reached maximum capacity.' },
            { personId: 3, error: 'Participant must be at least 18 years old.' },
        ]);
    });

    it('owes nothing on a place that is already active', () => {
        const r = aggregateEnrollOutcomes([
            { personId: 1, ok: true, status: 200, active: true },
            { personId: 2, ok: false, status: 409 },
        ]);
        expect(r.enrolledIds).toEqual([1, 2]);
        expect(r.owedIds).toEqual([2]);
    });

    it('falls back to a default message when the route gives no error string', () => {
        const r = aggregateEnrollOutcomes([{ personId: 1, ok: false, status: 500 }]);
        expect(r.refused).toEqual([{ personId: 1, error: 'Failed to enroll in program.' }]);
    });
});

describe('buildShopifyCheckoutUrl', () => {
    it('charges qty=N of the single variant with comma-joined account ids and the encoded checkout signature', () => {
        const url = buildShopifyCheckoutUrl('shop.example.com', 'gid123', [11, 22, 33], 7, 'sig+/=');
        expect(url).toBe(
            'https://shop.example.com/cart/gid123:3?attributes[CheckMeIn_Account_ID]=11,22,33&attributes[Program_ID]=7&attributes[CheckMeIn_Checkout_Sig]=sig%2B%2F%3D'
        );
    });

    it('uses qty=1 and a single account id for a lone enrollee', () => {
        const url = buildShopifyCheckoutUrl('shop.example.com', 'gid123', [11], '7', 'sig+/=');
        expect(url).toBe(
            'https://shop.example.com/cart/gid123:1?attributes[CheckMeIn_Account_ID]=11&attributes[Program_ID]=7&attributes[CheckMeIn_Checkout_Sig]=sig%2B%2F%3D'
        );
    });

    // Single-pool model: a member's checkout carries a server-minted discount
    // code (mintMemberDiscountCode) prepended, mirroring buildMembershipCheckoutUrl.
    it('prepends discount=<code> when a discount code is given', () => {
        const url = buildShopifyCheckoutUrl('shop.example.com', 'gid123', [11], '7', 'sig+/=', 'PRG7-ABCD');
        expect(url).toBe(
            'https://shop.example.com/cart/gid123:1?discount=PRG7-ABCD&attributes[CheckMeIn_Account_ID]=11&attributes[Program_ID]=7&attributes[CheckMeIn_Checkout_Sig]=sig%2B%2F%3D'
        );
    });

    it('omits the discount param entirely when the code is null/undefined', () => {
        const url = buildShopifyCheckoutUrl('shop.example.com', 'gid123', [11], '7', 'sig+/=', null);
        expect(url).toBe(
            'https://shop.example.com/cart/gid123:1?attributes[CheckMeIn_Account_ID]=11&attributes[Program_ID]=7&attributes[CheckMeIn_Checkout_Sig]=sig%2B%2F%3D'
        );
    });
});

describe('findRepeatPayments', () => {
    const names: Record<number, string> = { 11: 'Ada', 12: 'Ben' };
    const nameOf = (id: number) => names[id];

    it('does not flag a new child whose sibling is already paid', () => {
        expect(findRepeatPayments([12], [{ personId: 11, status: 'ACTIVE' }], nameOf)).toEqual([]);
    });

    it('flags the same child already paid', () => {
        expect(findRepeatPayments([11, 12], [{ personId: 11, status: 'ACTIVE' }], nameOf))
            .toEqual([{ personId: 11, name: 'Ada' }]);
    });

    // Resuming an abandoned checkout is the normal path, not a repeat payment.
    it('does not flag a child whose enrollment is still pending', () => {
        expect(findRepeatPayments([12], [{ personId: 12, status: 'PENDING' }], nameOf)).toEqual([]);
    });

    it('falls back to the roster name, then a generic label', () => {
        expect(findRepeatPayments([13], [{ personId: 13, status: 'ACTIVE', person: { name: 'Cy' } }], nameOf)[0].name).toBe('Cy');
        expect(findRepeatPayments([14], [{ personId: 14, status: 'ACTIVE' }], nameOf)[0].name).toBe('This participant');
    });
});
