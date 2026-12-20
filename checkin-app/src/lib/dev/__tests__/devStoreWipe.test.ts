/**
 * @jest-environment node
 */
import { DEV_SEED_TAG } from "@/lib/dev/devStoreSetup";
import { DEV_STORE_WIPE_SCOPES, isAppMintedCode, isKeptProduct, wipeDevStore, type DevStoreWipeAdmin } from "@/lib/dev/devStoreWipe";
import { DEV_SEED_VOLUNTEER_DISCOUNT_CODE } from "@/lib/dev/linkNames";

function fakeStore(scopes: readonly string[] = DEV_STORE_WIPE_SCOPES) {
    const orders = new Set(["o1", "o2"]);
    const customers = new Set(["c1"]);
    const discounts = new Map([
        ["d1", "PRG12-H34-ABCD1234"],
        ["d2", "PRG999999901-H1-ABCD1234"],
        ["d3", "dev-seed volunteer membership"],
    ]);
    const admin = {
        grantedScopes: jest.fn(async () => [...scopes]),
        orderIds: jest.fn(async () => [...orders]),
        customerIds: jest.fn(async () => [...customers]),
        discounts: jest.fn(async () => [...discounts].map(([id, title]) => ({ id, title }))),
        products: jest.fn(async () => [
            { title: "dev-seed Membership", tags: [DEV_SEED_TAG] },
            { title: "citest-product-abc", tags: [] },
            { title: "Hand-made tee", tags: [] },
        ]),
        deleteOrder: jest.fn(async (id: string): Promise<string | null> => {
            orders.delete(id);
            return null;
        }),
        deleteCustomer: jest.fn(async (id: string): Promise<string | null> => {
            if (orders.size > 0) return "Customer has orders";
            customers.delete(id);
            return null;
        }),
        deleteDiscount: jest.fn(async (id: string): Promise<string | null> => {
            discounts.delete(id);
            return null;
        }),
    } satisfies DevStoreWipeAdmin;
    return { admin, orders, customers, discounts };
}

it("deletes every order, then every customer, then only app-minted codes, and lists unknown products", async () => {
    const store = fakeStore();
    const report = await wipeDevStore(store.admin);
    expect(report).toEqual({ orders: 2, customers: 1, discounts: 1, unknownProducts: ["Hand-made tee"] });
    expect([...store.discounts.keys()]).toEqual(["d2", "d3"]);
});

it("deletes nothing when the app lacks a scope it deletes with", async () => {
    const store = fakeStore(["write_orders", "write_discounts"]);
    await expect(wipeDevStore(store.admin)).rejects.toThrow(/lacks write_customers; nothing was deleted/);
    expect(store.admin.deleteOrder).not.toHaveBeenCalled();
});

it("fails when Shopify refuses a delete", async () => {
    const store = fakeStore();
    store.admin.deleteOrder.mockResolvedValue("Order cannot be deleted");
    await expect(wipeDevStore(store.admin)).rejects.toThrow(/orders: 2 of 2 deletes refused: Order cannot be deleted/);
});

it("keeps the volunteer code, citest codes, dev-seed products and citest products", () => {
    expect(isAppMintedCode(DEV_SEED_VOLUNTEER_DISCOUNT_CODE)).toBe(false);
    expect(isAppMintedCode("PRG999999950-H2-XYZ")).toBe(false);
    expect(isAppMintedCode("PRG7-ABCD")).toBe(true);
    expect(isKeptProduct({ title: "x", tags: [DEV_SEED_TAG] })).toBe(true);
    expect(isKeptProduct({ title: "citest-x", tags: [] })).toBe(true);
    expect(isKeptProduct({ title: "x", tags: ["other"] })).toBe(false);
});
