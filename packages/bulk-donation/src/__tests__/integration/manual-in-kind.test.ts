/**
 * The no-receipt in-kind entry: ops picks catalog items with a quantity and an optional
 * suggested value, the donation is stored with its donor, and its goods load into inventory keyed
 * `donation:<id>`. Finance sets the value later, when accepting it.
 */
import { it, expect, beforeEach, vi } from "vitest";
import type { ResolvedInventoryDelta } from "@checkin/receipt-types";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { configureBulkDonation } from "../../runtime";
import { loadInKindInventory, recordInKindWithoutReceipt } from "../../inKind";
import type { ManualInKindInput } from "../../lib/in-kind-schemas";
import { manualInKindService } from "../../services/manualInKindService";
import { TEST_ORG_ID } from "../helpers/factories";
import { ServiceError } from "@checkin/component-kit";

const DRILL = "0011111111116";
const BITS = "0022222222223";
const CATALOG = new Map([
  [DRILL, { gtin13: DRILL, name: "Cordless Drill" }],
  [BITS, { gtin13: BITS, name: "Drill Bits" }],
]);

const input: ManualInKindInput = {
  donor: { firstName: "Jane", lastName: "Donor", companyName: "Acme", email: "donor@example.org", noEmail: false },
  donationDate: "2026-10-01",
  lines: [
    { gtin13: DRILL, quantity: 2, description: "Cordless drill, boxed", suggestedValueCents: 15000 },
    { gtin13: BITS, quantity: 10, description: null, suggestedValueCents: 2500 },
  ],
};

let applied: ResolvedInventoryDelta[];
let applyFails: boolean | Error;

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.manualInKindDonation.deleteMany({});
  applied = [];
  applyFails = false;
  configureBulkDonation({
    auth: { getPrincipal: async () => ({ id: 1, name: "testops" }) },
    org: async () => ({ id: TEST_ORG_ID, name: "Test Org" }),
    catalog: { search: async () => [...CATALOG.values()], getItem: async (g) => CATALOG.get(g) ?? null },
    inventory: {
      apply: async (delta) => {
        if (applyFails) throw applyFails === true ? new Error("inventory down") : applyFails;
        applied.push(delta);
      },
      failureReason: async () => null,
    },
  });
});

describeDb("recordInKindWithoutReceipt", () => {
  it("stores the donor and lines, audits without donor fields, and loads goods under donation:<id>", async () => {
    const { id, inventoryLoaded } = await recordInKindWithoutReceipt(input);

    expect(inventoryLoaded).toBe(true);
    const row = await db.manualInKindDonation.findUniqueOrThrow({ where: { id }, include: { lines: true } });
    expect(row).toMatchObject({
      orgId: TEST_ORG_ID,
      donorFirstName: "Jane",
      donorLastName: "Donor",
      donorCompanyName: "Acme",
      donationDate: "2026-10-01",
      recordedByUserId: 1,
      recordedByUsername: "testops",
    });
    expect(row.inventoryLoadedAt).not.toBeNull();
    expect(row.lines.map(({ gtin13, quantity, description, suggestedValueCents }) => ({ gtin13, quantity, description, suggestedValueCents }))).toEqual(input.lines);
    expect(row.lines.map((l) => l.valueCents)).toEqual([null, null]);

    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ receiptId: `donation:${id}`, orgId: TEST_ORG_ID, retailer: null });
    expect(applied[0].lineItems.map((l) => [l.gtin13, l.quantityDelta, l.provisionalName])).toEqual([
      [DRILL, 2, "Cordless drill, boxed"],
      [BITS, 10, BITS],
    ]);

    const [event] = await db.workflowEvent.findMany({ where: { orgId: TEST_ORG_ID } });
    expect(event).toMatchObject({ entityType: "manual_in_kind", entityId: String(id), eventType: "MANUAL_IN_KIND_RECORDED", actorUserId: 1 });
    expect(JSON.parse(event.payload ?? "{}")).toEqual({ lineCount: 2, suggestedTotalCents: 17500 });
    for (const donorField of ["Jane", "Donor", "Acme"]) expect(event.payload).not.toContain(donorField);
  });

  it("rejects an item that is not in the catalog, recording nothing", async () => {
    await expect(
      recordInKindWithoutReceipt({ ...input, lines: [{ gtin13: "0099999999999", quantity: 1 }] }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await db.manualInKindDonation.count()).toBe(0);
    expect(applied).toHaveLength(0);
  });

  it("answers that the catalog is unavailable when its database is unreachable, recording nothing", async () => {
    configureBulkDonation({
      auth: { getPrincipal: async () => ({ id: 1, name: "testops" }) },
      org: async () => ({ id: TEST_ORG_ID, name: "Test Org" }),
      catalog: {
        search: async () => [],
        getItem: async () => {
          throw Object.assign(new Error("Can't reach database server"), { code: "P1001" });
        },
      },
    });
    await expect(recordInKindWithoutReceipt(input)).rejects.toMatchObject({ status: 503, message: "The catalog is unavailable; try again" });
    expect(await db.manualInKindDonation.count()).toBe(0);
    expect(applied).toHaveLength(0);
  });

  it("keeps the donation when the load fails, and a retry loads it once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    applyFails = true;
    const { id, inventoryLoaded } = await recordInKindWithoutReceipt(input);
    expect(inventoryLoaded).toBe(false);
    expect((await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).inventoryLoadedAt).toBeNull();

    applyFails = false;
    await loadInKindInventory(id);
    expect(applied.map((d) => d.receiptId)).toEqual([`donation:${id}`]);
    expect((await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).inventoryLoadedAt).not.toBeNull();
    expect(await db.manualInKindDonation.count()).toBe(1);
  });

  it("logs a failed load's kind, and passes a refusal through to the caller", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    applyFails = true;
    const { id } = await recordInKindWithoutReceipt(input);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`donation ${id} .*failed \\(bug\\)`)), expect.anything());

    applyFails = new ServiceError(409, "This source was already applied with a different inventory delta.");
    await expect(loadInKindInventory(id)).rejects.toMatchObject({ status: 409 });
    expect(warned).toHaveBeenLastCalledWith(expect.stringMatching(/failed \(data\)/), applyFails);
  });

  it.each([401, 403])("answers a callee's %i as a fault in our software, not the viewer's permission", async (status) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { id } = await recordInKindWithoutReceipt(input);
    applyFails = new ServiceError(status, "Forbidden");
    const failed = await loadInKindInventory(id).catch((e: unknown) => e);
    expect(failed).toMatchObject({ status: 500, message: expect.stringMatching(/fault in our software/), cause: applyFails });
    expect((failed as Error).message).not.toMatch(/Forbidden|permission/);
  });

  it("records a gift with no suggested value", async () => {
    const { id } = await recordInKindWithoutReceipt({ ...input, lines: [{ gtin13: DRILL, quantity: 1 }] });
    const row = await db.manualInKindDonation.findUniqueOrThrow({ where: { id }, include: { lines: true } });
    expect(row.lines.map(({ valueCents, suggestedValueCents, description }) => ({ valueCents, suggestedValueCents, description }))).toEqual([
      { valueCents: null, suggestedValueCents: null, description: null },
    ]);
  });

  it.each(["REFUSED", "RETURNED"] as const)("does not load the goods of a %s gift", async (outcome) => {
    applyFails = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { id } = await recordInKindWithoutReceipt(input);
    await db.manualInKindDonation.update({ where: { id }, data: { decisionOutcome: outcome } });
    applyFails = false;

    await expect(loadInKindInventory(id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/goods do not go into stock/) });
    expect(applied).toEqual([]);
    expect((await db.manualInKindDonation.findUniqueOrThrow({ where: { id } })).inventoryLoadedAt).toBeNull();
  });

  it("does not load another org's donation", async () => {
    const { id } = await recordInKindWithoutReceipt(input);
    await expect(manualInKindService.loadInventory("other-org", id)).rejects.toMatchObject({ status: 404 });
  });
});

describeDb("manualInKindService.list", () => {
  it("selects the donor only when asked", async () => {
    await recordInKindWithoutReceipt(input);
    const [withDonor] = await manualInKindService.list(TEST_ORG_ID, true);
    expect(withDonor).toHaveProperty("donorLastName");
    const [row] = await manualInKindService.list(TEST_ORG_ID, false);
    expect(row).not.toHaveProperty("donorLastName");
  });
});

