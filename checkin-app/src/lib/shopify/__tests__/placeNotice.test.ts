import { placeNoticeHtml, withPlaceNotice } from '../placeNotice';

const NAME = 'Example Makerspace';
const notice = placeNoticeHtml(NAME);
const STAFF = '<p>Bring a laptop.</p>';

describe('placeNoticeHtml', () => {
    it('names the organization', () => {
        expect(notice).toBe('<p>Claim a place in the Example Makerspace app before you pay. Buying this item does not reserve or guarantee a place in the program. If a place was not claimed in the app first, your payment is subject to refund.</p>');
    });

    it('says "our app" without a name, and "the" once', () => {
        expect(placeNoticeHtml(null)).toContain('Claim a place in our app before you pay.');
        expect(placeNoticeHtml('The Example Makerspace')).toBe(notice);
    });

    it('escapes the name', () => {
        expect(placeNoticeHtml('Makers <b>& Co')).toContain('in the Makers &lt;b&gt;&amp; Co app');
    });
});

describe('withPlaceNotice', () => {
    it('puts a missing notice above the existing text', () => {
        expect(withPlaceNotice('', NAME)).toBe(notice);
        expect(withPlaceNotice(STAFF, NAME)).toBe(`${notice}\n${STAFF}`);
    });

    it.each([
        ['as sent', notice],
        ['below other text', `${STAFF}${notice}`],
        ['re-spaced and re-tagged', notice.replace('. Buying', '.</p>\n<p>Buying').replace('a place', '<strong>a&nbsp;place</strong>')],
        ['below text that starts the same way', `<p>Claim a place in the spring run.</p>${notice}`],
    ])('leaves a notice alone: %s', (_what, html) => {
        expect(withPlaceNotice(html, NAME)).toBe(html);
    });

    it('leaves the notice alone however Shopify escapes the name', () => {
        const html = placeNoticeHtml("Pat's Makers & Co");
        expect(withPlaceNotice(html, "Pat's Makers & Co")).toBe(html);
        const unescaped = html.replace('&#39;', "'");
        expect(withPlaceNotice(unescaped, "Pat's Makers & Co")).toBe(unescaped);
    });

    it('replaces only the name when it changes, from and to any name', () => {
        const around = (n: string) => `${STAFF}${n}<p>Ask us anything.</p>`;
        expect(withPlaceNotice(around(notice), 'Makers $& Co')).toBe(around(placeNoticeHtml('Makers $& Co')));
        expect(withPlaceNotice(around(placeNoticeHtml(null)), NAME)).toBe(around(notice));
    });

    it('keeps tags balanced when one opens inside the name', () => {
        const html = notice.replace('Example Makerspace app', '<b>Example Makerspace app</b>');
        expect(withPlaceNotice(html, 'New Name')).toContain('in the New Name<b> app</b> before');
    });

    it('keeps the name already there when the current one is unknown', () => {
        expect(withPlaceNotice(notice, null)).toBe(notice);
    });
});
