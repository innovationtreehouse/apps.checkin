import { recoverStrandedQbExpenses } from "../lib/expense-qb-processor";
import type { PostingTurn } from "@checkin/quickbooks";
import { drainExpenseOutbox } from "../lib/expense-qb-poster";
import { checkQbDrift } from "../lib/expense-qb-drift";
import { logError } from "../lib/logger";
import { sweepOutcomeNotices } from "../lib/outcome-notices";
import { catchUpCatalogEvents } from "./catalogEventConsumer";
import { replayReceivedPayloads } from "./intakeService";

/** Logs why a sweep part failed; the cron's response carries only `{ error: true }`. */
const failed = (part: string) => (err: unknown) => {
  logError("expense_sweep_failed", { part }, err);
  return { error: true };
};

/**
 * Expense's catch-up step for the host's daily reconcile cron: unfinished intake payloads and the
 * S5 cursor replay. Each part fails on its own. Returns counts only.
 */
export async function runExpenseCatchUp() {
  const intake = await replayReceivedPayloads().catch(failed("intake"));
  const catalogEvents = await catchUpCatalogEvents().catch(failed("catalogEvents"));
  return { intake, catalogEvents };
}

/**
 * Expense's QuickBooks step: stranded QB recovery, the outbox drain, the QB-3 drift check, then the
 * hand-over of outcome emails never tried to the email outbox. Each part fails on its own; an expense
 * the recovery or drift check could not handle, or a hand-over that leaves a notice stuck, fails its part too. Returns counts only, and the names of the parts that
 * failed so the host can record them on the cron run.
 */
export async function runExpenseQbPosting(turn?: PostingTurn) {
  // Each QuickBooks step renews the posting slot first; once another run holds it, the rest are skipped.
  const holds = async () => !turn || (await turn.renew());
  const stranded = await recoverStrandedQbExpenses().catch(failed("stranded"));
  const qbPost = (await holds()) ? await drainExpenseOutbox(new Date(), turn).catch(failed("qbPost")) : "slot_lost";
  const qbDrift = (await holds()) ? await checkQbDrift().catch(failed("qbDrift")) : "slot_lost";
  const outcomeNotices = await sweepOutcomeNotices().catch(failed("outcomeNotices"));
  const parts = { stranded, qbPost, qbDrift, outcomeNotices };
  const failedParts = Object.entries(parts).flatMap(([part, outcome]) => (typeof outcome === "object" && "error" in outcome ? [part] : []));
  if (typeof stranded === "object" && "failed" in stranded && stranded.failed > 0) failedParts.push("stranded");
  if (typeof qbDrift === "object" && "failed" in qbDrift && qbDrift.failed > 0) failedParts.push("qbDrift");
  if (!("error" in outcomeNotices) && outcomeNotices.failed > 0) failedParts.push("outcomeNotices");
  return { ...parts, failedParts };
}
