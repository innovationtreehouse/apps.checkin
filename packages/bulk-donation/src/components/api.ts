"use client";
import { createElement } from "react";
import { createClient, errorMessage, HttpError, refusalMessage, showError, showSuccess, useOrgTimeFormat, useViewer, type Loaded } from "@checkin/component-ui";

/**
 * Client fetch helpers. Every donation read and write goes through the host's
 * routes under /api/donations/*; the routes gate server-side, so the client
 * only uses the caller's role to decorate the UI.
 */
const BASE = "/api/donations";

export const { api, useLoad } = createClient(BASE);

/** Whether the viewer may write. Mirrors the write routes' FINANCE gate (BOARD reads only). */
export function useCanWrite(): boolean {
  return useViewer()?.isFinance === true;
}

export interface OwnerOption {
  id: number;
  name: string;
}

/** checkin's active budget-owner buckets, read from the host's bucket route. */
export function useOwners(): Loaded<OwnerOption[]> {
  return useLoad<OwnerOption[]>("/api/budget-owners");
}

export function ownerName(owners: readonly OwnerOption[] | null, id: number | null): string {
  if (id === null) return "—";
  return owners?.find((o) => o.id === id)?.name ?? `Owner #${id}`;
}

/** A route that will never take this request: a 4xx other than 401 (our wiring), 403 (the viewer's own permission) and 429 (a passing overload). */
export function isRefusal(e: unknown): e is HttpError {
  return e instanceof HttpError && e.status >= 400 && e.status < 500 && ![401, 403, 429].includes(e.status);
}

/** A failed inventory load, with a 403 told to the viewer as their own permission. */
export function loadError(e: unknown): unknown {
  return e instanceof HttpError && e.status === 403 ? new HttpError("You don't have permission to load goods into inventory.", 403) : e;
}

/** Shows a moment in the organization's zone, or a dash when there is none. */
export function useWhen(): (iso: string | null | undefined) => string {
  const { formatDateTime } = useOrgTimeFormat();
  return (iso) => (iso ? formatDateTime(iso) : "—");
}

/** Run a write, toast `ok` or let it announce the answer, then reload; a failure's chip stays up until dismissed. Returns whether it succeeded. */
export async function act<T>(call: () => Promise<T>, ok: string | ((result: T) => void), reload: () => void): Promise<boolean> {
  try {
    const result = await call();
    if (typeof ok === "string") showSuccess(ok);
    else ok(result);
    reload();
    return true;
  } catch (e) {
    const pane = { whiteSpace: "pre-line", maxHeight: "50vh", overflowY: "auto" } as const;
    showError(createElement("div", { style: pane }, refusalMessage(e)), { key: errorMessage(e) });
    return false;
  }
}

export { errorMessage, PAGE_SIZE, paged, type Loaded } from "@checkin/component-ui";
