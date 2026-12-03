/**
 * The access-scope check each sync run makes before reading: which required scopes
 * an installation lacks, and the one-sentence error that fails the run.
 */
import { it, expect, describe } from "vitest";
import { ACCESS_SCOPES_QUERY, MissingScopesError, REQUIRED_SCOPES, assertRequiredScopes, missingScopes } from "../../src/shopify/scopes.js";
import { fakeClient } from "../helpers/fakeClient.js";

const installation = (handles: string[]) => ({ currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) } });

describe("missingScopes", () => {
  it("is empty when every required scope is granted", () => {
    expect(missingScopes([...REQUIRED_SCOPES, "read_all_orders"])).toEqual([]);
  });

  it("names each required scope not granted, in the required order", () => {
    expect(missingScopes(["read_orders", "read_customers"])).toEqual([
      "read_products",
      "read_shopify_payments_accounts",
      "read_shopify_payments_payouts",
    ]);
  });

  it("takes a write scope as granting its read scope", () => {
    const granted = REQUIRED_SCOPES.filter((s) => s !== "read_products").concat("write_products");
    expect(missingScopes(granted)).toEqual([]);
  });
});

describe("assertRequiredScopes", () => {
  it("asks Shopify for the installation's scopes and passes when all are held", async () => {
    const client = fakeClient(installation([...REQUIRED_SCOPES]));
    await expect(assertRequiredScopes(client)).resolves.toBeUndefined();
    expect(client.calls.map((c) => c.query)).toEqual([ACCESS_SCOPES_QUERY]);
  });

  it("fails naming the missing scope and how to grant it", async () => {
    const client = fakeClient(installation(REQUIRED_SCOPES.filter((s) => s !== "read_products")));
    const err = await assertRequiredScopes(client).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MissingScopesError);
    expect((err as MissingScopesError).missing).toEqual(["read_products"]);
    expect((err as Error).message).toBe(
      "Shopify app is missing access scope: read_products. Add it to the app, release a new version, and install the update on the store.",
    );
  });
});
