# Shopify live contract tests

The suite in `checkin-app/shopify-live/` drives the app's real `lib/shopify/`
functions against a real Shopify **dev store**, with no fetch mocks. It runs
weekly, never in PR CI.

## What it catches that mocks cannot

A mocked test verifies the request *we* build. It cannot see what Shopify does
with it. Three classes only a live store answers:

- **Semantics we depend on.** That a fixed-amount discount is valued per unit
  rather than once per cart — the multi-child household overcharge — and that a
  deny inventory policy actually refuses oversell, and that resending a keyed
  inventory delta under the same idempotency key never applies it twice.
- **API-version sunsets.** The Admin API version is pinned. Shopify retires
  versions quarterly, and a lapsed pin is silently served by a different version
  rather than refused. The canary suite turns that into a red weekly run instead of
  a quiet change in production behaviour.
- **Contract shape.** Fields, headers and scopes as Shopify actually stores and
  enforces them, not as fixtures remember them. The first live run is what caught
  the member-discount mint depending on a REST scope no store app grants.

## Running it

- **Weekly (Mondays 08:17 UTC) and on demand** via the `shopify` job of
  `.github/workflows/vendor-live.yml` (`workflow_dispatch`), gated on the
  `SHOPIFY_LIVE_ENABLED` repo variable. One run at a time. A failing scheduled
  run opens an issue per failing assumption ID (see "Failure path" in
  `docs/ops/vendor-assumptions.md`); the suite gates no deploy.
- **By hand:** `npm run test:shopify-live` from `checkin-app/`, with dev-store
  credentials in the environment.
- **Credentials a run needs:** `SHOPIFY_STORE_DOMAIN` and
  `SHOPIFY_LIVE_ALLOWED_DOMAIN` (both the dev store; the workflow sets both from
  the `SHOPIFY_LIVE_ALLOWED_DOMAIN` repo variable), plus `SHOPIFY_CLIENT_ID` /
  `SHOPIFY_CLIENT_SECRET` for the dev store app. Scopes: `write_products`,
  `write_inventory`, `write_discounts`, `read_locations`, and `write_orders`
  for the checkout.
- **The filenames are load-bearing.** Suites are `*.shopify-live.ts`, not
  `*.test.ts`, which keeps them structurally invisible to every other jest
  invocation — including the coverage scripts, which override the ignore list on
  the command line and would otherwise pick them up. Keep the suffix.

## The checkout

`shopify-live/checkout.shopify-checkout.ts` is a Playwright spec, run by
`playwright.shopify-live.config.ts` (the only config that matches
`*.shopify-checkout.ts`) in the same `shopify` job, after the jest suite. It buys
one seat of a `citest-` product (stock 3, `deny`) through the password-protected
storefront with a cart link from the app's own builder (`buildShopifyCheckoutUrl`,
ids in the reserved `citest` range) and the Bogus gateway, then reads the order
back at the pinned Admin API version, refunds it with restock, and cancels and
deletes it. Its tests carry SHOP-14, 15 and 16; the plan of record is "The
Shopify checkout" in `docs/ops/vendor-assumptions.md`. ops-dev receives the
order's `orders/paid` webhook and ignores it as a test order.

- **By hand:** `npx playwright install chromium`, then
  `npx playwright test --config playwright.shopify-live.config.ts` from
  `checkin-app/`, with the suite's credentials plus
  `SHOPIFY_LIVE_STOREFRONT_PASSWORD`.
- **Store settings it needs:** `write_orders` on the dev store app, and the
  Bogus gateway turned on.
- **Could not run.** The guard and the storefront password are checked when the
  spec loads, so a refusal leaves no test result. A bot challenge skips every
  test; the spec never tries to solve one. Either way the report job opens
  `Vendor checks could not run: shopify-checkout`.
- **No traces or screenshots.** They would carry the checkout's pages into an
  artifact, so the config turns them off; the password is posted to the
  storefront's form directly, so no step records it.

## Dev-store-only — never relax this

The suite creates and deletes real catalog objects, so pointing it at the
production store has to be impossible by construction, not by convention.
`shopify-live/guard.ts` refuses to run unless all three hold:

1. the domain is not the production store — refused outright, whatever else is
   configured;
2. `SHOPIFY_STORE_DOMAIN` equals `SHOPIFY_LIVE_ALLOWED_DOMAIN`. The vendor-live
   workflow sets the domain from that repo variable, and names no store itself.
   The dev-setup and dev-rebuild workflows take the domain from the deployed dev
   app, so there a store the variable does not name is refused;
3. the domain is a `*.myshopify.com` storefront.

An unset variable leaves the domain empty, and the guard refuses to run. The
production check is a code constant, so no variable value can lift it; removing
it is the change to refuse.

The guard is a pure module with no jest or app imports, covered by the normal
unit run (`src/lib/__tests__/shopifyLiveGuard.test.ts`) — so the thing standing
between the suite and production is verified in CI even though the suite itself
never runs there. The janitor goes through the same guard.

## Cleanup

Every resource the suite creates is titled `citest-…` (minted discount codes use
a reserved `PRG9999999xx-` program-id range instead, since their title is the
code; the checkout's order is cancelled and deleted by the spec itself) and is registered the moment its id is known, so a failed assertion still
cleans up in `afterAll`.

`scripts/shopify-live-janitor.ts` sweeps tagged resources before each run with a
24-hour cutoff, clearing anything a crashed run left behind, and again afterwards
on `always()` with a 0-hour cutoff — a red run must not leak catalog objects. It
is safe to run by hand:

```bash
npx tsx scripts/shopify-live-janitor.ts
```
