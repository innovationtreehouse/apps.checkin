/**
 * @jest-environment node
 */
jest.mock("@/lib/shopify/accessScopes", () => ({
    ...jest.requireActual<typeof import("@/lib/shopify/accessScopes")>("@/lib/shopify/accessScopes"),
    checkShopifyScopes: jest.fn(),
}));
const switchWrite = jest.fn();
const createMany = jest.fn();
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        program: { findMany: jest.fn(async () => []), updateMany: jest.fn(async () => ({ count: 0 })) },
        $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ boardSettings: { createMany, updateMany: switchWrite } })),
    },
}));
jest.mock("@/lib/auditActor", () => ({ personActor: jest.fn(() => ({})), recordAudit: jest.fn() }));
jest.mock("@/lib/programs/saleSweep", () => ({ hideEndedProducts: jest.fn(async () => 0) }));
jest.mock("@/lib/programs/storeClosed", () => ({ isProgramStoreClosed: jest.fn(async () => true) }));
jest.mock("@/lib/shopify/stock", () => ({ setProgramInventory: jest.fn(async () => true) }));
jest.mock("@/lib/finance/matchAudit", () => ({ runMatchAudit: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({ orgToday: jest.fn(async () => new Date("2026-12-01")) }));

import { checkShopifyScopes, REQUIRED_SHOPIFY_SCOPES } from "@/lib/shopify/accessScopes";
import { closeProgramStore, openProgramStore, storeSwitchRefusalMessage, type StoreSwitchRefusal } from "@/lib/programs/storeSwitch";

const scopes = jest.mocked(checkShopifyScopes);
const scope = (handle: string) => REQUIRED_SHOPIFY_SCOPES.filter((s) => s.handle === handle);
const writeInventory = scope("write_inventory");

beforeEach(() => {
    jest.clearAllMocks();
    switchWrite.mockResolvedValue({ count: 1 });
});

describe("closeProgramStore: Shopify permissions", () => {
    it("closes the store when every permission is granted", async () => {
        scopes.mockResolvedValue({ checked: true, missing: [] });
        const result = await closeProgramStore(7);
        expect("refused" in result).toBe(false);
        expect(switchWrite).toHaveBeenCalledWith(expect.objectContaining({ data: { programStoreClosedAt: expect.any(Date) } }));
        // The switch updates the row on a condition, so a missing row is created first.
        expect(createMany).toHaveBeenCalledWith({ data: [{ id: 1 }], skipDuplicates: true });
        expect(createMany.mock.invocationCallOrder[0]).toBeLessThan(switchWrite.mock.invocationCallOrder[0]);
    });

    it("closes the store when only a permission the close does not use is missing", async () => {
        scopes.mockResolvedValue({ checked: true, missing: scope("read_orders") });
        const result = await closeProgramStore(7);
        expect("refused" in result).toBe(false);
        expect(switchWrite).toHaveBeenCalled();
    });

    it("refuses, naming the missing permission, and leaves the switch alone", async () => {
        scopes.mockResolvedValue({ checked: true, missing: writeInventory });
        const result = await closeProgramStore(7);
        expect(result).toEqual({ refused: "missingShopifyPermissions", missing: [expect.stringContaining("write_inventory")] });
        expect(storeSwitchRefusalMessage(result as StoreSwitchRefusal)).toContain(
            "Shopify: the app is missing permission write_inventory, needed to set program stock to 0 at the store switch.",
        );
        expect(switchWrite).not.toHaveBeenCalled();
    });

    it("refuses when the permissions can't be read", async () => {
        scopes.mockResolvedValue({ checked: false, reason: "network down" });
        const result = await closeProgramStore(7);
        expect(result).toEqual({ refused: "shopifyPermissionsUnchecked", reason: "network down" });
        expect(storeSwitchRefusalMessage(result as StoreSwitchRefusal)).toContain("Couldn't check Shopify permissions: network down.");
        expect(switchWrite).not.toHaveBeenCalled();
    });
});

describe("openProgramStore: never gated on permissions", () => {
    it("reopens without reading Shopify permissions", async () => {
        const { runMatchAudit } = jest.requireMock<typeof import("@/lib/finance/matchAudit")>("@/lib/finance/matchAudit");
        jest.mocked(runMatchAudit).mockResolvedValue({ configured: true, variantCoverage: { lines: 1, withVariant: 1 }, configuredVariants: 1, orders: [], memberships: [], enrollments: [] });
        const result = await openProgramStore(7);
        expect(result).toEqual({ recounted: [] });
        expect(scopes).not.toHaveBeenCalled();
        expect(switchWrite).toHaveBeenCalledWith(expect.objectContaining({ data: { programStoreClosedAt: null } }));
    });
});
