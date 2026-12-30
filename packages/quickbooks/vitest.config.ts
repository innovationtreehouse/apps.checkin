import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "live/**/*.test.ts"],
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
