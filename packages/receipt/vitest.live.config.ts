import { defineConfig } from "vitest/config";

// The Gmail live checks (docs/ops/vendor-assumptions.md), run only by the gmail job of
// .github/workflows/vendor-live.yml. No other runner matches *.gmail-live.ts.
export default defineConfig({
  test: {
    include: ["live/**/*.gmail-live.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 60_000,
  },
});
