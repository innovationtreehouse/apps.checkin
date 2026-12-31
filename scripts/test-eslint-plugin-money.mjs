#!/usr/bin/env node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuleTester } from "eslint";
import money from "./eslint-plugin-money.mjs";

const rule = money.rules["no-hand-conversion"];
const tester = new RuleTester({ languageOptions: { ecmaVersion: "latest", sourceType: "module" } });

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inApp = path.join(repo, "checkin-app/src/lib/example.ts");
const inPackage = path.join(repo, "packages/example/src/index.ts");

const toCents = [{ message: /dollarsToCents/ }];
const toDollars = [{ message: /formatCents.*centsToDollars.*centsToDecimalString/ }];

delete process.env.MONEY_BASELINE;
tester.run("no-hand-conversion", rule, {
  valid: [
    // Lines from the app and the libraries that are not money.
    "const at = { x_coord: Math.round((f.x_pct / 100) * pageWidth), y_coord: Math.round((f.y_pct / 100) * pageHeight) };",
    "const size = { abs_width: Math.round((f.w_pct / 100) * pageWidth), abs_height: Math.round((f.h_pct / 100) * pageHeight) };",
    "const yMax = Math.ceil(maxP99 / 100) * 100 + 50;",
    "const progress = (c) => (c.total === 0 ? 100 : Math.round((done(c) / c.total) * 100));",
    "const limits = { uploadBytesPerPersonPerDay: 100 * MB };",
    "export const MAIL_RAW_BYTES = 100 * 1024 * 1024;",
    // Each exception's other forms.
    "100 * (done / total);",
    "discountPercent / 100; taxPCT / 100; row.Percent * 100; 100 * pct; pct /= 100; row.pct *= 100;",
    "Math.floor(x / 100) * 100; Math.round(x / 100) * 100; 100 * Math.ceil(x / 100);",
    "MB * 100; 5 * 100; 100 * sizes.MAX_MB;",
    // Another number, or 100 on the other side of a division.
    "x * 1000; x / 10; x *= 10; 100 / x; x + 100; x += 100; x = 100; x % 100;",
  ],
  invalid: [
    { code: "Math.round(v * 100);", errors: toCents },
    { code: "100 * price;", errors: toCents },
    { code: "dollars *= 100;", errors: toCents },
    { code: "saved / 100;", errors: toDollars },
    { code: "row.amount /= 100;", errors: toDollars },
    { code: "(row.receiptTotalCents / 100).toFixed(2);", errors: toDollars },
    { code: "(a ?? b ?? 0) / 100;", errors: toDollars },
    // A constant is an exception for multiplication only.
    { code: "MAX_CENTS / 100;", errors: toDollars },
    { code: "2500 / 100;", errors: toDollars },
    // The percentage must be the operand itself, by the end of its name.
    { code: "pctOf(x) / 100; percentile / 100;", errors: 2 },
    { code: "rows[pct] / 100;", errors: toDollars },
    // Either half of a rounding to a hundred is a conversion on its own.
    { code: "Math.round(cents / 100);", errors: toDollars },
    { code: "Math.round(cents / 100) * 10;", errors: toDollars },
    { code: "Math.round(dollars) * 100;", errors: toCents },
    { code: "Math.max(cents / 100) * 100;", errors: 2 },
    { code: "(cents / 100) * 100;", errors: toDollars },
  ],
});

// The baseline: a file at its allowance passes, over it reports every hit, under it asks for a lower entry.
const dir = mkdtempSync(path.join(tmpdir(), "money-baseline-"));
try {
  const baseline = path.join(dir, "baseline.json");
  writeFileSync(baseline, JSON.stringify({ "no-hand-conversion": { "checkin-app/src/lib/example.ts": 2 } }));
  const at = { filename: inApp, options: [{ baseline }] };
  tester.run("no-hand-conversion baseline", rule, {
    valid: [{ ...at, code: "v * 100; v / 100;" }],
    invalid: [
      { ...at, code: "v * 100; v / 100; v *= 100;", errors: [1, 2, 3].map(() => ({ message: /may have 2, it has 3/ })) },
      { ...at, code: "v * 100;", errors: [{ message: /has 1 of its 2 allowed; lower its entry/ }] },
      { ...at, code: "v * 10;", errors: [{ message: /has 0 of its 2 allowed/ }] },
      { ...at, filename: inPackage, code: "v * 100;", errors: 1 },
    ],
  });
  process.env.MONEY_BASELINE = "off";
  tester.run("no-hand-conversion with the baseline off", rule, {
    valid: [{ ...at, code: "v * 10;" }],
    invalid: [{ ...at, code: "v * 100; v / 100;", errors: 2 }],
  });
} finally {
  delete process.env.MONEY_BASELINE;
  rmSync(dir, { recursive: true });
}
console.log("test-eslint-plugin-money: ok");
