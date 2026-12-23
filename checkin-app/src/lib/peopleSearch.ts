import { searchId } from "@/lib/searchId";

/** Most people a search picker lists at once. A list this long may be cut, and the picker says so. */
export const PEOPLE_PICKER_LIMIT = 50;

/**
 * The people search for a type-to-search picker. An id search takes no limit: it also matches
 * names and emails holding the digits, and typing more cannot bring back an id a cut dropped.
 */
export function peoplePickerUrl(query: string, params: Record<string, string> = {}): string {
    const rest = new URLSearchParams(params);
    if (searchId(query) === null) rest.set("limit", String(PEOPLE_PICKER_LIMIT));
    return `/api/people/search?q=${encodeURIComponent(query)}${rest.size ? `&${rest}` : ""}`;
}
