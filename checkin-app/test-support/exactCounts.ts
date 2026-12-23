/** Allowlist entry: the exact number of exceptions in the file, and why they are allowed. */
export type Allowlist = Record<string, [count: number, reason: string]>;

/** One message per file whose exception count differs from its allowlist entry, either way. */
export function countProblems(found: Map<string, number[]>, allowlist: Allowlist, fix: string): string[] {
    return [...new Set([...found.keys(), ...Object.keys(allowlist)])].sort().flatMap((file) => {
        const lines = found.get(file) ?? [];
        const want = allowlist[file]?.[0] ?? 0;
        if (lines.length === want) return [];
        const head = `${file}: ${lines.length} found (lines ${lines.join(', ') || 'none'}), allowlisted ${want}. `;
        return [head + (lines.length > want ? fix : 'Lower its ALLOWLIST count, or drop the entry at 0.')];
    });
}
