import { defineConfig } from "vitest/config";

// The QuickBooks live checks (docs/ops/vendor-assumptions.md), run only by the quickbooks job of
// .github/workflows/vendor-live.yml. No other runner matches *.qbo-live.ts.
export default defineConfig({
  test: {
    include: ["live/**/*.qbo-live.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
