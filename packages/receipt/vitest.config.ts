import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Boot a throwaway, migration-fresh Postgres once per run; setupEnv publishes its URL
    // into RECEIPT_DATABASE_URL inside the worker so the DB-gated suites (describeDb) run
    // against it. If Docker is absent the harness provides no URL and those suites skip —
    // `npm test` stays green without Docker.
    globalSetup: ["./test/globalSetup.ts"],
    setupFiles: ["./test/setupEnv.ts"],
    include: ["src/__tests__/unit/**/*.test.ts", "src/__tests__/integration/**/*.test.ts", "live/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    // DB-backed suites share one receipt DB and clean via clearAll at their own start, so
    // files must not run in parallel against each other.
    fileParallelism: false,
    // v8 coverage slows the mail-intake flood-limit suites past the 5s default.
    testTimeout: 15_000,
    coverage: {
      provider: "v8",
      include: ["src/**"],
      // Pages are covered by the browser e2e tier, not here.
      exclude: [
        "src/pages/**",
        "**/*.tsx",
        "src/**/__tests__/**",
        "src/**/*.test.ts",
        "**/*.d.ts",
        "src/generated/**",
      ],
      // Finance-library floor, measured with the database tier on.
      thresholds: { lines: 85 },
    },
  },
});
