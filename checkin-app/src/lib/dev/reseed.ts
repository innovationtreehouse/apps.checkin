import type { FixtureClient } from "@/lib/dev/fixtureClient";
import { seedBaseline } from "@/lib/dev/seed-helpers";
import { seedScenario } from "@/lib/dev/seedScenario";
import { seedStates } from "@/lib/dev/seedStates";
import { seedLibraries } from "@/lib/dev/seedLibraries";
import { seedExpenseThresholds, seedPipeline } from "@/lib/dev/seedPipeline";

/** Checkin's reseed after a reset (docs/ops/dev-instance.md, "Reset"): the baseline, the scenario, then the states it does not reach. */
export async function reseedCheckin(prisma: FixtureClient): Promise<void> {
    await seedBaseline(prisma);
    await seedScenario(prisma);
    await seedStates(prisma);
}

/**
 * The capital thresholds, the library seeds, then the receipt pipeline. Runs after reseedCheckin, whose people and buckets they name.
 * Returns the libraries with no database configured; with any missing, nothing is seeded.
 */
export async function reseedLibraries(prisma: FixtureClient): Promise<string[]> {
    await seedExpenseThresholds(prisma);
    const missing = await seedLibraries(prisma, { includeWaiting: true });
    if (missing.length === 0) await seedPipeline(prisma);
    return missing;
}
