/**
 * @jest-environment node
 */
jest.mock("@/lib/shopify/client", () => ({
    ...jest.requireActual<typeof import("@/lib/shopify/client")>("@/lib/shopify/client"),
    getAccessToken: jest.fn(async () => "test-token"),
}));

import { checkShopifyScopes, getShopifyScopeHealth, missingForStoreClose, missingShopifyScopes, REQUIRED_SHOPIFY_SCOPES } from "@/lib/shopify/accessScopes";
import { getAccessToken } from "@/lib/shopify/client";

const ALL = REQUIRED_SHOPIFY_SCOPES.map((s) => s.handle);
const saved = { env: process.env.CHECKIN_ENV, domain: process.env.SHOPIFY_STORE_DOMAIN };
const fetchMock = jest.fn();
const realFetch = global.fetch;

function answer(handles: string[]) {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: { currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) } } }), { status: 200 }));
}

beforeEach(() => {
    process.env.CHECKIN_ENV = "dev";
    process.env.SHOPIFY_STORE_DOMAIN = "store.example.test";
    fetchMock.mockReset();
    global.fetch = fetchMock;
    jest.mocked(getAccessToken).mockResolvedValue("test-token");
});
afterAll(() => {
    global.fetch = realFetch;
    process.env.CHECKIN_ENV = saved.env;
    if (saved.domain === undefined) delete process.env.SHOPIFY_STORE_DOMAIN;
    else process.env.SHOPIFY_STORE_DOMAIN = saved.domain;
});

describe("missingShopifyScopes", () => {
    it("lists nothing when every required scope is granted", () => {
        expect(missingShopifyScopes(ALL)).toEqual([]);
    });

    it("counts a write grant as the matching read", () => {
        const missing = missingShopifyScopes(["write_products", "write_inventory", "write_locations", "write_orders"]);
        expect(missing).toEqual([]);
    });

    it("does not count a read grant as the matching write", () => {
        const missing = missingShopifyScopes(["read_products", "write_inventory", "read_locations", "read_orders"]);
        expect(missing.map((s) => s.handle)).toEqual(["write_products"]);
    });
});

describe("checkShopifyScopes", () => {
    it("asks the installed app for its granted scopes", async () => {
        answer(ALL);
        await expect(checkShopifyScopes()).resolves.toEqual({ checked: true, missing: [] });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://store.example.test/admin/api/2026-01/graphql.json");
        expect(JSON.parse(init.body).query).toContain("currentAppInstallation { accessScopes { handle } }");
    });

    it("lists a missing scope", async () => {
        answer(ALL.filter((h) => h !== "write_inventory"));
        const result = await checkShopifyScopes();
        expect(result).toEqual({ checked: true, missing: [expect.objectContaining({ handle: "write_inventory" })] });
    });

    it("reports a failed read instead of a verdict", async () => {
        fetchMock.mockRejectedValue(new Error("network down"));
        await expect(checkShopifyScopes()).resolves.toEqual({ checked: false, reason: "network down" });
    });

    it("reports a refused read", async () => {
        fetchMock.mockResolvedValue(new Response("nope", { status: 401 }));
        await expect(checkShopifyScopes()).resolves.toEqual({ checked: false, reason: "Shopify answered 401" });
    });

    it("reports a GraphQL error", async () => {
        fetchMock.mockResolvedValue(new Response(JSON.stringify({ errors: [{ message: "Access denied" }] }), { status: 200 }));
        await expect(checkShopifyScopes()).resolves.toEqual({ checked: false, reason: "Shopify answered: Access denied" });
    });

    it("reports a missing token", async () => {
        jest.mocked(getAccessToken).mockResolvedValue(null);
        const result = await checkShopifyScopes();
        expect(result.checked).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("grants everything to the local Shopify mock without a call", async () => {
        process.env.CHECKIN_ENV = "local";
        await expect(checkShopifyScopes()).resolves.toEqual({ checked: true, missing: [] });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("getShopifyScopeHealth", () => {
    it("shows one green row when every scope is granted", async () => {
        answer(ALL);
        const rows = await getShopifyScopeHealth();
        expect(rows).toHaveLength(1);
        expect(rows[0].ok).toBe(true);
    });

    it("shows a red row per missing scope, naming it and what needs it", async () => {
        answer(["write_products", "read_orders"]);
        const rows = await getShopifyScopeHealth();
        expect(rows.map((r) => r.ok)).toEqual([false, false]);
        expect(rows.map((r) => r.detail)).toEqual([
            "Shopify: the app is missing permission write_inventory, needed to set program stock to 0 at the store switch.",
            "Shopify: the app is missing permission read_locations, needed to find the store location that holds program stock.",
        ]);
    });

    it("shows a missing read_orders, which the store close does not need", async () => {
        answer(["write_products", "write_inventory", "read_locations"]);
        const rows = await getShopifyScopeHealth();
        expect(rows).toEqual([expect.objectContaining({ ok: false, detail: expect.stringContaining("missing permission read_orders") })]);
        expect(missingForStoreClose(missingShopifyScopes(["write_products", "write_inventory", "read_locations"]))).toEqual([]);
    });

    it("shows a failed check as red", async () => {
        fetchMock.mockRejectedValue(new Error("network down"));
        expect(await getShopifyScopeHealth()).toEqual([
            expect.objectContaining({ ok: false, detail: "Couldn't check Shopify permissions: network down." }),
        ]);
    });
});
