"use server";

import { revalidatePath } from "next/cache";
import { fixtureClient, type FixtureClient } from "@/lib/dev/fixtureClient";
import { assertDevActor } from "@/lib/dev/guard";
import { truncateDevDatabases } from "@/lib/dev/reset";
import { recordLedger, recentActivity, type LedgerEntry } from "@/lib/dev/ledger";
import { linkDevExternalIds } from "@/lib/dev/link";
import { DevLinkError } from "@/lib/dev/linkError";
import {
    seedBaseline,
    createFamily,
    createProgram,
    createEvent,
    createCheckins,
} from "@/lib/dev/seed-helpers";
import { seedScenario } from "@/lib/dev/seedScenario";
import { seedStates } from "@/lib/dev/seedStates";
import { seedLibraries } from "@/lib/dev/seedLibraries";
import { seedPipeline } from "@/lib/dev/seedPipeline";

/**
 * The dev dashboard's server actions (docs/ops/dev-instance.md, "The dev dashboard"). Every export is fenced by
 * assertDevActor() — dead in prod, org-verified in dev, relaxed on local — so the client can never
 * reach these in production and an unverified visitor can never drive them. Each mutating action
 * writes a ledger row (attributed to the real human) and revalidates the layout so the UI reflects
 * the new data.
 */

export type ActionResult = { ok: true; summary: string };
/** A reset that could not reach QuickBooks or find what it names: the tester sees the message. */
export type ResetResult = ActionResult | { ok: false; error: string };

// ── Macros (additive scenario seeders) ─────────────────────────────────────
async function runMacro(kind: string, fn: (db: FixtureClient) => Promise<string>): Promise<ActionResult> {
    const real = await assertDevActor();
    const summary = await fn(fixtureClient);
    await recordLedger(`macro:${kind}`, real, summary);
    revalidatePath("/", "layout");
    return { ok: true, summary };
}

export async function macroFamily(): Promise<ActionResult> {
    return runMacro("family", createFamily);
}
export async function macroProgram(): Promise<ActionResult> {
    return runMacro("program", createProgram);
}
export async function macroEvent(): Promise<ActionResult> {
    return runMacro("event", createEvent);
}
export async function macroCheckins(): Promise<ActionResult> {
    return runMacro("checkins", createCheckins);
}

// ── Reset (truncate every database + reseed + link; docs/ops/dev-instance.md, "Reset") ──
export async function resetDevInstance(): Promise<ResetResult> {
    const real = await assertDevActor();

    let detail: string | null = null;
    try {
        const { skipped } = await truncateDevDatabases(fixtureClient, () => reseed(fixtureClient));
        if (skipped.length) detail = `not configured: ${skipped.join(", ")}`;
    } catch (e) {
        await recordLedger("reset", real, `failed: ${e instanceof Error ? e.message : String(e)}`);
        revalidatePath("/", "layout");
        if (e instanceof DevLinkError) return { ok: false, error: e.message };
        throw e;
    }

    // A DevLinkError is returned, not thrown, because a production build hides a thrown server-action message.
    let linked: string;
    try {
        linked = await linkDevExternalIds();
    } catch (err) {
        if (!(err instanceof DevLinkError)) throw err;
        await recordLedger("reset", real, [detail, `Link failed: ${err.message}`].filter(Boolean).join("; "));
        revalidatePath("/", "layout");
        return { ok: false, error: err.message };
    }

    await recordLedger("reset", real, [detail, linked].filter(Boolean).join("; "));
    revalidatePath("/", "layout");
    return { ok: true, summary: [`Dev instance reset to baseline.`, detail && `Skipped databases (${detail}).`, linked].filter(Boolean).join(" ") };
}

// The scenario's people and buckets come before the library seeds and the pipeline, which name them.
async function reseed(prisma: FixtureClient): Promise<void> {
    await seedBaseline(prisma);
    await seedScenario(prisma);
    await seedStates(prisma);
    if ((await seedLibraries(prisma, { includeWaiting: true })).length === 0) await seedPipeline(prisma);
}

// ── Ledger reader (for the dashboard activity line + reset confirm dialog) ──
export async function getRecentActivity(limit = 5): Promise<LedgerEntry[]> {
    await assertDevActor();
    return recentActivity(limit);
}
