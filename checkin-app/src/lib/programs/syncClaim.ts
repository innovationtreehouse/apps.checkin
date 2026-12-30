/** A sync claim this old belongs to a run that died; the next run may take it over. Well past the creation calls' 20s-per-request deadlines. */
export const SYNC_CLAIM_STALE_MS = 10 * 60_000;

export const SYNC_RUNNING = "A Shopify sync for this program is running. Try again once it finishes.";

/** Whether a Sync to Shopify run still holds the program. */
export function syncClaimHeld(startedAt: Date | null | undefined, now: Date): boolean {
    return !!startedAt && now.getTime() - startedAt.getTime() <= SYNC_CLAIM_STALE_MS;
}
