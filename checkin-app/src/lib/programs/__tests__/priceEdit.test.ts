/** @jest-environment node */
import {
    heldPlacesLock, judgePriceEdit, OPENING_BOARD_ONLY, OPENING_NEEDS_FULL_PRICE, PRICES_BOARD_ONLY,
} from '../priceEdit';
import { PRICE_INVALID } from '../rules/programPrice';

const open = { orgMemberOnly: false, orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000 };
const membersOnly = { orgMemberOnly: true, orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 4000 };
const free = { orgMemberOnly: false, orgMemberPriceCents: null, nonOrgMemberPriceCents: null };

function edit(...args: Parameters<typeof judgePriceEdit>) {
    const result = judgePriceEdit(...args);
    if (!result.ok) throw new Error(result.message);
    return result.edit;
}

describe('judgePriceEdit', () => {
    it.each([
        ['nothing sent', {}],
        ['the current prices echoed back', { orgMemberPrice: '40', nonOrgMemberPrice: '50.00' }],
    ])('is no change for %s, whoever saves', (_label, patch) => {
        const result = edit(open, patch, false);
        expect(result).toMatchObject({ memberPriceChanged: false, fullPriceChanged: false, opensToEveryone: false, becomesFree: false });
        expect(heldPlacesLock(result)).toBe(false);
    });

    it.each([
        ['the member price', open, { orgMemberPrice: '45' }],
        ['the full price', open, { nonOrgMemberPrice: '55' }],
        ['free to paid', free, { orgMemberPrice: '45', nonOrgMemberPrice: '55' }],
        ['paid to free', open, { orgMemberPrice: null, nonOrgMemberPrice: '' }],
    ])('is locked by a held place, and refused to a leader: %s', (_label, current, patch) => {
        expect(heldPlacesLock(edit(current, patch, true))).toBe(true);
        expect(judgePriceEdit(current, patch, false)).toEqual({ ok: false, refusal: 'forbidden', message: PRICES_BOARD_ONLY });
    });

    it('moves the full price with the member price on a members-only program', () => {
        expect(edit(membersOnly, { orgMemberPrice: '45' }, true)).toMatchObject({ orgMemberPriceCents: 4500, nonOrgMemberPriceCents: 4500 });
        expect(edit(membersOnly, { orgMemberPrice: '45', nonOrgMemberPrice: '40' }, true)).toMatchObject({ nonOrgMemberPriceCents: 4500 });
    });

    it('leaves the full price alone when the member price moves on a program open to everyone', () => {
        expect(edit(open, { orgMemberPrice: '45' }, true)).toMatchObject({ orgMemberPriceCents: 4500, nonOrgMemberPriceCents: 5000 });
    });

    it('marks only a paid program losing its price as becoming free', () => {
        expect(edit(open, { orgMemberPrice: '', nonOrgMemberPrice: '' }, true).becomesFree).toBe(true);
        expect(edit(open, { nonOrgMemberPrice: '' }, true).becomesFree).toBe(false);
        expect(edit(free, {}, true).becomesFree).toBe(false);
    });

    it.each(['abc', '-5'])('refuses %s as a price', (price) => {
        expect(judgePriceEdit(open, { orgMemberPrice: price }, true)).toEqual({ ok: false, refusal: 'invalid', message: PRICE_INVALID });
    });
});

describe('opening a paid members-only program to everyone', () => {
    it.each([['no full price', {}], ['a blank one', { nonOrgMemberPrice: '' }], ['$0', { nonOrgMemberPrice: '0' }]])('refuses %s', (_label, sent) => {
        expect(judgePriceEdit(membersOnly, { orgMemberOnly: false, ...sent }, true)).toEqual({ ok: false, refusal: 'invalid', message: OPENING_NEEDS_FULL_PRICE });
    });

    it('takes a full price in the same save, and held places do not lock it', () => {
        const result = edit(membersOnly, { orgMemberOnly: false, nonOrgMemberPrice: '70' }, true);
        expect(result).toMatchObject({ opensToEveryone: true, orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 7000 });
        expect(heldPlacesLock(result)).toBe(false);
    });

    it('still locks the member price behind held places', () => {
        expect(heldPlacesLock(edit(membersOnly, { orgMemberOnly: false, orgMemberPrice: '45', nonOrgMemberPrice: '70' }, true))).toBe(true);
    });

    it('is refused to a leader, even at the stored full price', () => {
        expect(judgePriceEdit(membersOnly, { orgMemberOnly: false, nonOrgMemberPrice: '40' }, false)).toEqual({ ok: false, refusal: 'forbidden', message: OPENING_BOARD_ONLY });
    });

    it('needs no price on a free program', () => {
        expect(edit({ ...free, orgMemberOnly: true }, { orgMemberOnly: false }, false).opensToEveryone).toBe(false);
    });
});
