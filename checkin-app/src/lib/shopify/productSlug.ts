/** A program name as a handle segment: lower-case letters, digits and hyphens, at most 60 characters. */
export function programProductSlug(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}
