import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { withCron } from "@/lib/cronAuth";
import { runLifecycleReconcile } from "@/lib/lifecycleDrift";

/**
 * Invariant-driven lifecycle reconciler. Heals the membership columns and rows a
 * write left out of step, then scans every application with the machine's OWN
 * `validate()` oracle and records each finding the Problems list carries, which it
 * and its nightly email show for a human to resolve. Nothing ambiguous is
 * auto-mutated. A top-level `failed` puts failed heals on the job history.
 *
 * Complementary to `cron/reconcile-shopify`, which is order-driven. Same `withCron`
 * auth as the other crons.
 */
export const GET = withCron(async () => {
    const result = await runLifecycleReconcile();
    logger.info(`[lifecycle-reconcile] ${JSON.stringify(result)}`);
    return NextResponse.json({ success: true, ...result });
});
