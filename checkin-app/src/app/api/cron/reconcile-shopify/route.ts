import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { withCron } from "@/lib/cronAuth";
import { stepCrashed } from "@/lib/finishRun";
import { runReconcile } from "@/lib/finance/reconcile";
import { runSaleSweep } from "@/lib/programs/saleSweep";
import { runReconcile as runIncomeReconcile } from "@checkin/income";
import { getOrg } from "@/lib/components/host";
import { runExpenseCatchUp } from "@checkin/expense";
import { healProgramStock } from "@/lib/shopify/stock";
import { catchUpOrgEvents as catchUpInventoryEvents } from "@checkin/local-inventory";
import { catchUpOrgEvents as catchUpWorkflowEvents, sweepStuckApplying } from "@checkin/workflow-mapping";
import { sweepDonorLetters } from "@checkin/bulk-donation";
import { discardUnclaimedHeldMail, takeInMailbox, sweepExpiredFiles, sweepInterruptedOcr, sweepOutcomeNotices, sweepStuckUploaded } from "@checkin/receipt";

/**
 * Runs one step so its failure stays its own: logged, reported to the run under the library lanes
 * the step runs, and returned as `{ status: "error" }`.
 */
async function isolated<T>(name: string, failureName: string, step: () => Promise<T>, lanes: string[] = []): Promise<T | { status: "error" }> {
    let outcome: T | { status: "error" };
    try {
        outcome = await step();
    } catch (err) {
        logger.error(`[reconcile] ${failureName} failed:`, err);
        stepCrashed("reconcile-shopify", name, err, lanes);
        outcome = { status: "error" };
    }
    logger.info(`[reconcile] ${name} ${JSON.stringify(outcome)}`);
    return outcome;
}

/** A step that threw, or a part that caught its own throw and reports `{ error }`. */
function crashed(outcome: object): boolean {
    return ("status" in outcome && outcome.status === "error") || "error" in outcome;
}

/** The `failed` count of a step that has one, else 0. */
function rowsFailed(outcome: object): number {
    return "failed" in outcome && typeof outcome.failed === "number" ? outcome.failed : 0;
}

/**
 * Daily Shopify reconciler — schedule at 09:15 UTC, ~15 min behind s-read's
 * 09:00 UTC sync, so it reads a mirror that was just refreshed.
 *
 * DAILY, NOT HOURLY, and the cadence is a scale-to-zero constraint, not a taste
 * call: checkin and shopify_read share one Aurora cluster that auto-pauses at
 * min-capacity 0 after ~5 minutes with zero connections and zero queries. Every
 * run of this job opens connections and queries, i.e. WAKES that cluster — which
 * is exactly why s-read syncs daily. Running this hourly would pay that wake
 * cost every hour, and would re-read an unchanged mirror 23 times out of 24.
 * Sitting just behind s-read's sync piggybacks on the
 * wake s-read already causes (worst case one extra resume, absorbed by the
 * aurora-resume-retry extension — this is a background job, latency is free).
 *
 * The trade: a missed orders/paid webhook is recovered within ~24h rather than
 * ~1h. The reversal webhooks (api/webhooks/shopify/reversals) are the
 * low-latency path; this is the guaranteed backstop.
 *
 * Recovers missed orders/paid webhooks (advancing families past the paid
 * checkpoint) and raises refund/chargeback/cancel problems for the board. See
 * lib/finance/reconcile/. No-op when the mirror isn't wired
 * (config.shopifyReadDatabaseUrl() null — no SHOPIFY_READ_DB / override set).
 * The reconcile shares a lease with the payments page's refresh
 * (POST /api/finance-ops/payments/reconcile); when that refresh holds it, this step
 * does nothing and the response carries `leaseHeld: true`.
 *
 * Also runs the program-sale sweep (lib/programs/saleSweep.ts): ends sales whose
 * off-sale date has arrived, emails the board unpaid claims a week later, and adds the
 * place notice to program store items that lack it.
 *
 * Then matches paid payouts to QuickBooks deposits (the income library) on the
 * same fresh mirror. That step is isolated: its failure never fails checkin's
 * reconcile, and the response carries its counts only, no payout ids or amounts.
 *
 * Then runs the expense library's catch-up (intake replay, catalog events). Its failure never
 * fails checkin's reconcile; counts only. QuickBooks posting runs from api/cron/qbo-posting.
 *
 * Then re-pushes program stock the stock writer left owing (healProgramStock),
 * which needs no mirror. Isolated the same way.
 *
 * Then replays catalog events that local-inventory and workflow-mapping missed (a consumer that
 * threw during the catalog's post-commit call-out); local-inventory's step also merges stock for
 * pending provisionals the catalog has since resolved. Each step is isolated; counts only.
 *
 * Then pushes workflow-mapping receipts a crash left `applying` with no live push and no recorded
 * failure (sweepStuckApplying). Isolated the same way; counts only.
 *
 * Then the receipt library's catch-up step moves receipts stranded mid-OCR to
 * `ocr_failed`. Isolated the same way; the response carries its count only.
 *
 * Then moves receipts whose intake checks never ran out of `uploaded` into finance's
 * `flow_error` queue (sweepStuckUploaded). Isolated the same way; counts only.
 *
 * Then it takes in the receipt mailbox (takeInMailbox): each new file becomes a receipt waiting to
 * be read, capped per run, and the reading drain runs on after this request has answered.
 * Isolated the same way; counts only, "unbound" when no mailbox is set. A run
 * that could not read the mailbox counts toward the top-level `failed`, so the cron run records it.
 *
 * Then it hands the receipt outcome emails never tried to the email outbox (sweepOutcomeNotices), and the donor letters
 * for accepted gifts of goods never tried (sweepDonorLetters), which wait while the org's EIN is unset. Each isolated the
 * same way; counts only. A hand-over that fails leaves the notice or letter stuck on the Problems list with Retry.
 *
 * Last, the receipt retention steps: held mail nobody acted on for 90 days is discarded
 * (discardUnclaimedHeldMail), and stored files past their retention date are deleted
 * (sweepExpiredFiles). Each isolated the same way; counts only.
 *
 * The Shopify reconcile and the sale sweep run isolated too. The top-level `failed`, which the cron
 * run records, counts only what shows on no Problems item: every step or expense part that crashed,
 * every row a step reports as failed (reconcile orders, receipt sweeps, retention deletes), a catalog
 * catch-up that could not read the catalog's events, and a mailbox that could not be read. A catalog
 * event, provisional, stuck apply or outcome email that failed is its library's Problems item, so it is
 * not counted again here. Income's reconcile runs in one transaction, so it fails whole or not at all.
 */
export const GET = withCron(async () => {
    const result = await isolated("shopify", "Shopify reconcile", runReconcile);
    const saleSweep = await isolated("sale sweep", "program sale sweep", runSaleSweep);
    const income = await isolated("income", "income reconciliation", async () => runIncomeReconcile((await getOrg()).id));
    const expense = await isolated("expense", "expense catch-up", runExpenseCatchUp, ["expense intake", "expense intake-replay"]);
    const programStock = await isolated("program stock", "program stock heal", healProgramStock);
    const inventoryEvents = await isolated("inventory events", "inventory event catch-up", catchUpInventoryEvents);
    const workflowEvents = await isolated("workflow-mapping events", "workflow-mapping event catch-up", catchUpWorkflowEvents);
    const receivingApply = await isolated("workflow-mapping stuck applies", "workflow-mapping stuck-apply sweep", sweepStuckApplying);
    const receipt = await isolated("receipt", "receipt catch-up", sweepInterruptedOcr);
    const receiptStuck = await isolated("receipt stuck uploads", "receipt stuck-upload sweep", sweepStuckUploaded);
    const receiptMail = await isolated("receipt mail", "receipt mail intake", takeInMailbox);
    const receiptOutcomes = await isolated("receipt outcome emails", "receipt outcome emails", sweepOutcomeNotices);
    const donorLetters = await isolated("donor letters", "donor letter hand-over", async () => (process.env.BULK_DONATION_DATABASE_URL ? sweepDonorLetters() : { status: "unbound" as const }));
    const receiptHeldDiscard = await isolated("receipt held-mail discard", "receipt held-mail auto-discard", discardUnclaimedHeldMail);
    const receiptRetention = await isolated("receipt retention", "receipt file retention", sweepExpiredFiles);
    const steps = [result, saleSweep, income, expense, programStock, inventoryEvents, workflowEvents, receivingApply, receipt, receiptStuck, receiptMail, receiptOutcomes, donorLetters, receiptHeldDiscard, receiptRetention];
    const expenseParts = "intake" in expense ? [expense.intake, expense.catalogEvents] : [];
    const catalogCatchUps = [inventoryEvents, workflowEvents, ...("catalogEvents" in expense ? [expense.catalogEvents] : [])];
    const failed = [...steps, ...expenseParts].filter(crashed).length
        + [result, receipt, receiptStuck, receiptHeldDiscard, receiptRetention].reduce((sum, step) => sum + rowsFailed(step), 0)
        + catalogCatchUps.filter((step) => "unreadable" in step && step.unreadable).length
        + (receiptMail.status === "listing_failed" ? 1 : 0);
    const reconciled = "configured" in result ? result : { reconcile: result };
    return NextResponse.json({ success: true, ...reconciled, failed, saleSweep, income, expense, programStock, inventoryEvents, workflowEvents, receivingApply, receipt, receiptStuck, receiptMail, receiptOutcomes, donorLetters, receiptHeldDiscard, receiptRetention });
});
