import { defineConfig, devices } from "@playwright/test";

/**
 * The LIVE Shopify checkout (shopify-live/*.shopify-checkout.ts) against the dev
 * store, run only by the shopify job of .github/workflows/vendor-live.yml.
 * docs/ops/shopify-live-tests.md covers it.
 */
export default defineConfig({
  testDir: "./shopify-live",
  testMatch: "**/*.shopify-checkout.ts",
  workers: 1,
  fullyParallel: false,
  // A retry would buy a second seat from the stock the first attempt counted.
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  // The report job reads checkout-report.json beside the jest suite's report.json.
  reporter: [["list"], ["json", { outputFile: "checkout-report.json" }]],
  use: {
    ...devices["Desktop Chrome"],
    navigationTimeout: 60_000,
    actionTimeout: 30_000,
    // Traces and screenshots would carry the checkout's pages into an artifact.
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
