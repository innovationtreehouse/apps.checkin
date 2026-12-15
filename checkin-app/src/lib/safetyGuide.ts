/** True when `value` is an absolute http or https URL, the only form a tool's safety guide may take. */
export function isSafetyGuideUrl(value: unknown): value is string {
    if (typeof value !== "string") return false;
    try {
        const { protocol } = new URL(value);
        return protocol === "http:" || protocol === "https:";
    } catch {
        return false;
    }
}

export const SAFETY_GUIDE_URL_ERROR = "Safety guide must be a web link starting with http:// or https://";
