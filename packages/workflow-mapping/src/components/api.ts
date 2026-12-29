"use client";
import { createClient, useViewer } from "@checkin/component-ui";
import type { RecognitionStatus } from "../db/schema";

export { errorMessage, type Loaded } from "@checkin/component-ui";

/**
 * Client fetch helpers over the host's /api/workflow-mapping/* routes. The
 * routes gate server-side; the client reads the caller's role only to decide
 * which controls to show.
 */
export const { api, useLoad } = createClient("/api/workflow-mapping");

/** Mirrors the write routes' INVENTORY_MANAGER gate. */
export function useCanManage(): boolean {
  return useViewer()?.isInventoryManager === true;
}

/** Mirrors the close-out route's gate: inventory managers and the board. */
export function useCanCloseOut(): boolean {
  const viewer = useViewer();
  return viewer?.isInventoryManager === true || viewer?.isBoardMember === true;
}

export { STATE_LABEL, stateLabel } from "../lib/stateLabels";

export const STATE_COLOR: Record<string, string> = {
  pending_review: "yellow",
  applying: "blue",
  apply_failed: "red",
  resolved: "green",
  closed_by_hand: "gray",
};

/** The state colour; a resolved receipt with lines still on backorder is neutral, not green. */
export function stateColor(state: string, openBackorders: number): string {
  if (state === "resolved" && openBackorders > 0) return "gray";
  return STATE_COLOR[state] ?? "gray";
}

/** A line's mapping decision, in plain words. */
export const LINE_STATUS_LABEL: Record<RecognitionStatus, string> = {
  unrecognized: "Unrecognized",
  recognized: "Recognized",
  provisional: "Provisional",
  non_inventory: "Not inventory",
};

export const LINE_STATUS_COLOR: Record<RecognitionStatus, string> = {
  unrecognized: "yellow",
  recognized: "green",
  provisional: "violet",
  non_inventory: "gray",
};
