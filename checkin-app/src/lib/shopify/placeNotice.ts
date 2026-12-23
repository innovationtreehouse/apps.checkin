// The notice on a program's store items: buying one gives nobody a place, only a claim in the app does.

import { escapeHtml } from "@/lib/email-templates/base";

const BEFORE_NAME = "Claim a place in";
const AFTER_NAME = "app before you pay. Buying this item does not reserve or guarantee a place in the program. If a place was not claimed in the app first, your payment is subject to refund.";

/** Whose app the notice names: "the Example Makerspace", or "our" when the organization has no name. */
function owner(orgName: string | null): string {
    return orgName ? `the ${orgName.replace(/^the\s+/i, "")}` : "our";
}

export function placeNoticeHtml(orgName: string | null): string {
    return `<p>${BEFORE_NAME} ${escapeHtml(owner(orgName))} ${AFTER_NAME}</p>`;
}

/** What the store's editor may put between two words: spacing and tags. */
const GAP = "(?:\\s|&nbsp;|<[^>]*>)*";
const wordsOf = (text: string) => (text.match(/\w+|[.,]/g) ?? []).map((word) => (/\w/.test(word) ? word : `\\${word}`)).join(GAP);
/** The notice under any organization's name: (before the name)(the name)(after it). */
const NOTICE = new RegExp(`(${wordsOf(BEFORE_NAME)}${GAP})((?:(?!${wordsOf(BEFORE_NAME)})[\\s\\S])*?)(${GAP}${wordsOf(AFTER_NAME)})`, "gi");

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** The text a reader sees, so Shopify's own way of escaping a name doesn't read as another name. */
function visibleText(html: string): string {
    return html
        .replace(/<[^>]*>/g, "")
        .replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|(amp|lt|gt|quot|apos|nbsp));/gi, (_match, dec?: string, hex?: string, named?: string) =>
            named ? NAMED_ENTITIES[named.toLowerCase()] : String.fromCodePoint(dec ? parseInt(dec, 10) : parseInt(hex ?? "", 16)))
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * The description with the notice in it: put above the existing text when missing, and
 * with only the organization's name replaced when it names another. Unchanged when it
 * already says so, or when the name is unknown and any notice is there.
 */
export function withPlaceNotice(html: string, orgName: string | null): string {
    let found = false;
    const renamed = html.replace(NOTICE, (notice: string, before: string, name: string, after: string) => {
        found = true;
        if (orgName === null || visibleText(name) === owner(orgName)) return notice;
        // Tags inside the name are kept, so one that closes outside it stays balanced.
        return `${before}${escapeHtml(owner(orgName))}${(name.match(/<[^>]*>/g) ?? []).join("")}${after}`;
    });
    if (found) return renamed;
    return [placeNoticeHtml(orgName), html].filter(Boolean).join("\n");
}
