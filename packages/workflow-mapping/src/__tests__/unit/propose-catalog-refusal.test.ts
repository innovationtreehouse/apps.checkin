/** Propose answers a payload outside the catalog contract as 400 before allocating a GTIN, keeps the status of an HTTP error the binding throws, and answers any other catalog failure as 502. */
import { httpError, ServiceError } from "@checkin/component-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogReader, CatalogSubmissions } from "../../contract";
import { configure } from "../helpers/setup";

const { loadEditableLine, updateEditableLine } = vi.hoisted(() => ({ loadEditableLine: vi.fn(), updateEditableLine: vi.fn() }));

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../lib/audit", () => ({ insertAuditEvent: vi.fn() }));
vi.mock("../../lib/auto-proceed", () => ({ tryAutoProceedApply: vi.fn() }));
vi.mock("../../services/receiptLookup", () => ({ loadEditableLine, updateEditableLine }));

const { lineItemService } = await import("../../services/lineItemService");

const catalogReader: CatalogReader = {
  lookupItems: async () => [],
  checkReferences: async () => {
    throw new Error("not called");
  },
  getActiveItem: async () => null,
  getOrgProvisionalItem: async () => null,
  searchOrgProvisionalItems: async () => [],
};
const proposeProvisionalItem = vi.fn<CatalogSubmissions["proposeProvisionalItem"]>();
const allocateProvisionalGtin = vi.fn<CatalogSubmissions["allocateProvisionalGtin"]>(async () => "0200002700001");
const catalogSubmissions: CatalogSubmissions = {
  proposeItemReference: async () => ({ id: 1 }),
  reportConflict: async () => ({ id: 2 }),
  allocateProvisionalGtin,
  proposeProvisionalItem,
};

const BODY = { proposedName: "Towels", proposedCategoryId: 1, proposedSubcategoryId: 1, proposedUsageBehavior: "Durable" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  loadEditableLine.mockResolvedValue({
    received: { id: 1, orgId: "org", receiptId: "r-1" },
    lineStatus: { id: 2 },
    receipt: { vendorName: "Hardware Co" },
    lineItem: { receiptLineItemId: 1, partNumber: "PN-1", description: "Towels" },
  });
  configure({ catalogReader, catalogSubmissions });
});

describe("proposeProvisionalItem catalog refusals", () => {
  it("keeps the 400 the binding answers for a payload outside the contract", async () => {
    proposeProvisionalItem.mockRejectedValue(httpError(400, "Invalid option", undefined, ["proposedUsageBehavior"]));
    await expect(lineItemService.proposeProvisionalItem(1, 2, BODY)).rejects.toMatchObject({
      status: 400,
      fields: ["proposedUsageBehavior"],
    });
    expect(updateEditableLine).not.toHaveBeenCalled();
  });

  it("answers a payload outside the contract as 400 without calling the catalog", async () => {
    await expect(lineItemService.proposeProvisionalItem(1, 2, { ...BODY, proposedName: "" })).rejects.toMatchObject({
      status: 400,
      fields: ["proposedName"],
    });
    expect(allocateProvisionalGtin).not.toHaveBeenCalled();
    expect(proposeProvisionalItem).not.toHaveBeenCalled();
    expect(updateEditableLine).not.toHaveBeenCalled();
  });

  it("allocates the GTIN once the payload passes and proposes it", async () => {
    proposeProvisionalItem.mockResolvedValue(undefined);
    await lineItemService.proposeProvisionalItem(1, 2, BODY);
    expect(allocateProvisionalGtin).toHaveBeenCalledTimes(1);
    expect(proposeProvisionalItem).toHaveBeenCalledWith(expect.objectContaining({ provisionalGtin13: "0200002700001", proposedName: "Towels" }));
  });

  it("answers a catalog ServiceError as 502", async () => {
    proposeProvisionalItem.mockRejectedValue(new ServiceError(409, "GTIN already proposed"));
    await expect(lineItemService.proposeProvisionalItem(1, 2, BODY)).rejects.toMatchObject({ status: 502, message: "GTIN already proposed" });
  });
});
