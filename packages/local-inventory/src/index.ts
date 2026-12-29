// Public surface of the @checkin/local-inventory library: the domain, plus the
// route factories and runtime seams below. Pages and nav are subpath exports.
export * from "./lib/db";
export { seedLocalInventory, type SeedStock } from "./seed";
export * from "./lib/gtin";
export * from "./lib/db/schema";

export * from "./lib/services/orgEventConsumer";

export * from "./workflows/index";

// Route + runtime surface the host wires in. Exposed off the main entry, not a
// subpath: Turbopack's Docker build resolves a package's `.` export only.
export * as routes from "./routes";
export {
  configureLocalInventory,
  getPrincipal,
  getOrgId,
  getNavCounts,
  inventoryApply,
  openBackordersByReceipt,
} from "./runtime";
export type {
  InventoryPrincipal,
  OrgIdentity,
  InventoryAuth,
  InventoryRuntimeConfig,
  InventoryRouteCtx,
  InventoryBag,
  InventoryRouteHandler,
  OrgEventRecord,
  CatalogEventSource,
} from "./contract";

export { retryStuckItem, stuckItems, type InventoryStuckStep } from "./stuckItems";
