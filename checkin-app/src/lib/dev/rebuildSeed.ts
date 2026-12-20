import { fixtureClient } from "@/lib/dev/fixtureClient";
import { DevResetRefused, truncateDevDatabases } from "@/lib/dev/reset";
import { reseedCheckin, reseedLibraries } from "@/lib/dev/reseed";
import { bindLibraryRuntimes } from "@/lib/dev/bindLibraries";
import { DevLinkError } from "@/lib/dev/linkError";

/** An error as the public workflow log may show it: a refusal's own message, otherwise its name and code, never text that names a host. */
export function describeRebuildError(error: unknown): string {
    if (error instanceof DevLinkError || error instanceof DevResetRefused) return error.message;
    if (!(error instanceof Error)) return "error";
    return "code" in error && typeof error.code === "string" ? `${error.name} ${error.code}` : error.name;
}

/**
 * The dashboard reset's clean-out and reseed for db-rebuild-dev.yml (docs/ops/dev-instance.md, "Rebuild"), without
 * the ledger row or the external-id link. Checkin is seeded or this throws. A library seed that fails leaves the
 * libraries empty and is reported in the returned lines; the dashboard reset fills them.
 */
export async function rebuildSeed(): Promise<string[]> {
    bindLibraryRuntimes();
    let libraries = "seeded";
    const { skipped } = await truncateDevDatabases(fixtureClient, async () => {
        await reseedCheckin(fixtureClient);
        try {
            const missing = await reseedLibraries(fixtureClient);
            if (missing.length) libraries = `not seeded, no database for: ${missing.join(", ")}`;
        } catch (error) {
            libraries = `not seeded (${describeRebuildError(error)}); the dashboard reset seeds them`;
        }
    });
    const lines = [`checkin seeded; libraries ${libraries}`];
    if (skipped.length) lines.push(`not truncated, no connection configured: ${skipped.join(", ")}`);
    return lines;
}
