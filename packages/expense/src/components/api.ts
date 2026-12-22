"use client";
import { createClient, errorMessage, HttpError, notifyNavCounts, refusalMessage, showError, showSuccess, useViewer } from "@checkin/component-ui";
import { bucketChoices, type Bucket } from "../lib/buckets";

/**
 * Client fetch helpers. Every expense read and write goes through the host's routes under
 * /api/expense/*; the routes gate and filter server-side, so the client uses the caller's
 * roles only to decide which controls to show.
 */
const BASE = "/api/expense";

export const { api, useLoad } = createClient(BASE);

/**
 * Sends a write, shows the outcome, and reports whether it succeeded. A success tells the
 * host nav to refetch its pills, since any write can change the holds, flags or sign-off counts.
 * A refusal whose code is in `onCode` hands its words to that in place of showing them.
 */
export async function send(path: string, method: string, body: unknown, success: string, onCode: Record<string, (message: string) => void> = {}): Promise<boolean> {
  try {
    await api(path, { method, body: JSON.stringify(body) });
    notifyNavCounts();
    showSuccess(success);
    return true;
  } catch (err) {
    const handler = err instanceof HttpError && err.code !== null ? onCode[err.code] : undefined;
    if (handler) {
      handler(errorMessage(err));
      return false;
    }
    // A refusal stays on screen until dismissed.
    showError(refusalMessage(err));
    return false;
  }
}

/** Leaves for `href`, as a fresh page load so every list and count is reread. */
export function goTo(href: string): void {
  window.location.assign(href);
}

/** The viewer's finance roles. */
export function useRoles(): { isFinance: boolean; isBoard: boolean } {
  const viewer = useViewer();
  return { isFinance: viewer?.isFinance === true, isBoard: viewer?.isBoardMember === true };
}

export { errorMessage, PAGE_SIZE, paged, type Loaded } from "@checkin/component-ui";

export type { Bucket } from "../lib/buckets";

/** Bucket picker options from the registered local-owners route (FINANCE and Board). */
export function useBuckets(enabled: boolean): { value: string; label: string }[] {
  const { data } = useLoad<Bucket[]>(enabled ? "/local-owners" : null);
  return bucketChoices(data);
}
