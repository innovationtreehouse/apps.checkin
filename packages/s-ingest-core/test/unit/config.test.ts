/**
 * Unit tests for config loading. Both loaders take an explicit env object, so they are
 * pure and need no process.env manipulation. The split exists so the loader/inject path
 * (DB only) never trips over missing Shopify credentials — both halves are covered here.
 */
import { describe, it, expect } from "vitest";
import { loadCutoverDate, loadDbConfig, loadFiscalYearEndMonth, loadShopifyConfig } from "../../src/config.js";

describe("loadDbConfig", () => {
  it("loads the database url and derives storeId from STORE_ID", () => {
    const cfg = loadDbConfig({ SHOPIFY_READ_DATABASE_URL: "postgresql://x", STORE_ID: "explicit-store" } as NodeJS.ProcessEnv);
    expect(cfg.databaseUrl).toBe("postgresql://x");
    expect(cfg.storeId).toBe("explicit-store");
  });

  it("falls back to SHOPIFY_SHOP, then to 'default', for storeId", () => {
    expect(loadDbConfig({ SHOPIFY_READ_DATABASE_URL: "postgresql://x", SHOPIFY_SHOP: "shop.myshopify.com" } as NodeJS.ProcessEnv).storeId).toBe(
      "shop.myshopify.com",
    );
    expect(loadDbConfig({ SHOPIFY_READ_DATABASE_URL: "postgresql://x" } as NodeJS.ProcessEnv).storeId).toBe("default");
  });

  it("throws when SHOPIFY_READ_DATABASE_URL is missing (the loader/inject path's one hard requirement)", () => {
    expect(() => loadDbConfig({} as NodeJS.ProcessEnv)).toThrow();
  });
});

describe("loadShopifyConfig", () => {
  const base = {
    SHOPIFY_SHOP: "shop.myshopify.com",
    SHOPIFY_ADMIN_TOKEN: "tok",
    CUTOVER_DATE: "2026-01-01",
  } as NodeJS.ProcessEnv;

  it("loads credentials and derives the GraphQL endpoint from shop + apiVersion", () => {
    const cfg = loadShopifyConfig({ ...base, SHOPIFY_API_VERSION: "2025-07" });
    expect(cfg.shop).toBe("shop.myshopify.com");
    expect(cfg.adminToken).toBe("tok");
    expect(cfg.apiVersion).toBe("2025-07");
    expect(cfg.endpoint).toBe("https://shop.myshopify.com/admin/api/2025-07/graphql.json");
  });

  it("defaults SHOPIFY_API_VERSION when unset", () => {
    const cfg = loadShopifyConfig(base);
    expect(cfg.apiVersion).toBe("2026-04");
    expect(cfg.endpoint).toContain("/2026-04/");
  });

  it("throws when a required Shopify credential is missing", () => {
    expect(() => loadShopifyConfig({ SHOPIFY_ADMIN_TOKEN: "tok", CUTOVER_DATE: "2026-01-01" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadShopifyConfig({ SHOPIFY_SHOP: "s", SHOPIFY_ADMIN_TOKEN: "tok" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("accepts SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET in place of a static admin token", () => {
    const cfg = loadShopifyConfig({
      SHOPIFY_SHOP: "shop.myshopify.com",
      SHOPIFY_CLIENT_ID: "cid",
      SHOPIFY_CLIENT_SECRET: "csecret",
      CUTOVER_DATE: "2026-01-01",
    } as NodeJS.ProcessEnv);
    expect(cfg.adminToken).toBeUndefined();
    expect(cfg.clientId).toBe("cid");
    expect(cfg.clientSecret).toBe("csecret");
  });

  it("passes through both a static token and client-credential fields when all are present (precedence is enforced at token-acquisition time, not here)", () => {
    const cfg = loadShopifyConfig({
      SHOPIFY_SHOP: "s",
      SHOPIFY_ADMIN_TOKEN: "tok",
      SHOPIFY_CLIENT_ID: "cid",
      SHOPIFY_CLIENT_SECRET: "csecret",
      CUTOVER_DATE: "2026-01-01",
    } as NodeJS.ProcessEnv);
    expect(cfg.adminToken).toBe("tok");
    expect(cfg.clientId).toBe("cid");
    expect(cfg.clientSecret).toBe("csecret");
  });

  it("throws when neither a static token nor a full client-credentials pair is present", () => {
    expect(() => loadShopifyConfig({ SHOPIFY_SHOP: "s", CUTOVER_DATE: "2026-01-01" } as NodeJS.ProcessEnv)).toThrow();
    // A lone client id (no secret) doesn't satisfy the pair either.
    expect(() =>
      loadShopifyConfig({ SHOPIFY_SHOP: "s", SHOPIFY_CLIENT_ID: "cid", CUTOVER_DATE: "2026-01-01" } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});

describe("loadCutoverDate", () => {
  it("parses CUTOVER_DATE without needing Shopify credentials", () => {
    expect(loadCutoverDate({ CUTOVER_DATE: "2026-01-01" } as NodeJS.ProcessEnv)).toEqual(new Date("2026-01-01T00:00:00Z"));
  });

  it("throws when CUTOVER_DATE is missing or not a date", () => {
    expect(() => loadCutoverDate({} as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadCutoverDate({ CUTOVER_DATE: "soon" } as NodeJS.ProcessEnv)).toThrow(/must be a date/);
  });
});

describe("loadFiscalYearEndMonth", () => {
  it("defaults to June when FISCAL_YEAR_END_MONTH is unset", () => {
    expect(loadFiscalYearEndMonth({} as NodeJS.ProcessEnv)).toBe(6);
  });

  it("reads a month from 1 to 12", () => {
    expect(loadFiscalYearEndMonth({ FISCAL_YEAR_END_MONTH: "12" } as NodeJS.ProcessEnv)).toBe(12);
  });

  it("throws on a value that is not a month", () => {
    expect(() => loadFiscalYearEndMonth({ FISCAL_YEAR_END_MONTH: "0" } as NodeJS.ProcessEnv)).toThrow(/FISCAL_YEAR_END_MONTH/);
  });
});
