"use client";
import { createClient, useViewer } from "@checkin/component-ui";

export { lastPage } from "@checkin/component-ui";

/**
 * Shared client fetch helpers. All catalog reads/writes go
 * through checkin's human surface under /api/catalog/*; the route handlers gate
 * server-side, so the client only decorates the UI with the caller's role.
 */
const BASE = "/api/catalog";

export const { api, useLoad } = createClient(BASE);

/** Whether the viewer may curate the catalog (write). Mirrors the routes' INVENTORY_MANAGER gate. */
export function useCanManage(): boolean {
  return useViewer()?.isInventoryManager === true;
}
