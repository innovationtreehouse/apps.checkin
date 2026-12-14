/**
 * The Admin API access scopes the reader needs, and a check that the app holds them.
 * Run first inside each sync run, so a missing scope fails the run with one sentence
 * naming it, recorded on the run where checkin's Problems list and Diagnostics read it.
 */
import type { ShopifyClient } from "./client.js";

/** Every scope the reader's queries need. The README's scope list is this list. */
export const REQUIRED_SCOPES = [
  "read_orders",
  "read_customers",
  "read_products",
  "read_shopify_payments_accounts",
  "read_shopify_payments_payouts",
] as const;

export const ACCESS_SCOPES_QUERY = `
  query AccessScopes {
    currentAppInstallation {
      accessScopes { handle }
    }
  }
`;

/** The required scopes not in `granted`. A `write_` scope grants its `read_` scope. */
export function missingScopes(granted: string[]): string[] {
  const held = new Set(granted);
  return REQUIRED_SCOPES.filter((s) => !held.has(s) && !held.has(s.replace(/^read_/, "write_")));
}

export class MissingScopesError extends Error {
  constructor(readonly missing: string[]) {
    const one = missing.length === 1;
    super(
      `Shopify app is missing access scope${one ? "" : "s"}: ${missing.join(", ")}. ` +
        `Add ${one ? "it" : "them"} to the app, release a new version, and install the update on the store.`,
    );
    this.name = "MissingScopesError";
  }
}

/** Throws MissingScopesError when the app lacks any required scope. */
export async function assertRequiredScopes(client: ShopifyClient): Promise<void> {
  const data = await client.request<{ currentAppInstallation: { accessScopes: Array<{ handle: string }> } }>(ACCESS_SCOPES_QUERY);
  const missing = missingScopes(data.currentAppInstallation.accessScopes.map((s) => s.handle));
  if (missing.length > 0) throw new MissingScopesError(missing);
}
