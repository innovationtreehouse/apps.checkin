#!/usr/bin/env node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuleTester } from "eslint";
import time from "./eslint-plugin-time.mjs";

const rule = time.rules["no-server-zone"];
const tester = new RuleTester({
  languageOptions: { ecmaVersion: "latest", sourceType: "module", parserOptions: { ecmaFeatures: { jsx: true } } },
});

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inApp = path.join(repo, "checkin-app/src/lib/example.ts");
const inPackage = path.join(repo, "packages/example/src/index.ts");

tester.run("no-server-zone", rule, {
  valid: [
    "d.getUTCDate(); d.setUTCDate(1); d.getTime();",
    "new Date(); new Date(ms); new Date(value); new Date(Date.UTC(2026, 0, 31));",
    'new Date("2026-03-08"); new Date("2026-03-08T02:30:00Z"); new Date("2026-03-08T02:30:00-06:00");',
    "new Date(`${day}T00:00:00Z`);",
    'd.toLocaleDateString(undefined, { timeZone }); d.toLocaleTimeString("en-US", { timeZone: zone, hour: "numeric" });',
    "amount.toLocaleString(); amount.toLocaleString(undefined, { minimumFractionDigits: 2 });",
    'new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" });',
    'import { fromZonedTime, formatInTimeZone } from "date-fns-tz"; import { isBefore } from "date-fns";',
    "name.slice(0, 3); text.slice(0, 100); path.split('/')[0];",
    "await db.$queryRaw`SELECT now() AT TIME ZONE 'UTC'`;",
    "await db.$queryRaw`SELECT id FROM visits WHERE arrived_at > ${since}`;",
    "rows.slice(0, 10).map(render); rows.slice(0, 10).join(', '); const TOP = 10; rows.slice(0, TOP);",
    "sha.slice(0, 7);",
    "count.toLocaleString(); const total = 3; total.toLocaleString();",
    "new Date(at).toLocaleString(undefined, { timeZone });",
    "const o = { timeZone: zone, month: 'short' }; d.toLocaleDateString('en-US', o); d.toLocaleDateString('en-US', { ...o, day: 'numeric' });",
    "function show(d, options) { return d.toLocaleDateString(undefined, options); }",
  ],
  invalid: [
    { code: "new Date(row.at).toLocaleString();", errors: 1 },
    { code: "const date = new Date(value); date.toLocaleString();", errors: 1 },
    { code: "const o = { month: 'short' }; d.toLocaleDateString('en-US', o); d.toLocaleString('en-US', { ...o });", errors: 1 },
    { code: "d.toLocaleDateString('en-US', undefined);", errors: 1 },
    { code: 'Intl.DateTimeFormat("en-GB", { day: "numeric" });', errors: 1 },
    { code: 'import * as fns from "date-fns";', errors: 1 },
    { code: "const day = createdAt.slice(0, 10);", filename: inApp, errors: [{ message: /lib\/time/ }] },
    { code: "const day = createdAt.slice(0, 10);", filename: inPackage, errors: [{ message: /orgDay or orgDates/ }] },
    { code: "new Date(at).toLocaleDateString();", filename: inPackage, errors: [{ message: /useOrgTimeZone/ }] },
    { code: "d.setDate(d.getDate() - 30);", errors: 2 },
    { code: "d.setHours(0, 0, 0, 0);", errors: 1 },
    { code: "if (d.getDay() === 0) {}", errors: 1 },
    { code: "d.setFullYear(d.getFullYear() + years);", errors: 2 },
    { code: "new Date(2026, 0, 31);", errors: 1 },
    { code: 'new Date("2026-03-08T02:30:00");', errors: 1 },
    { code: "new Date(`${value}T${time}`);", errors: 1 },
    { code: "new Date(`${value}T00:00:00`);", errors: 1 },
    { code: "row.when.toLocaleDateString();", errors: 1 },
    { code: "row.when.toLocaleTimeString([], { hour: '2-digit' });", errors: 1 },
    { code: 'row.when.toLocaleString("en-US", { month: "short", day: "numeric" });', errors: 1 },
    { code: 'new Intl.DateTimeFormat("en-GB", { day: "numeric" });', errors: 1 },
    { code: 'import { addDays, setHours } from "date-fns";', errors: 2 },
    { code: 'import { toZonedTime } from "date-fns-tz";', errors: 1 },
    { code: "const day = at.toISOString().slice(0, 10);", errors: 1 },
    { code: "const day = at.toISOString().split('T')[0];", errors: 1 },
    { code: "<Text>Disclosed {ta.createdAt.slice(0, 10)}</Text>", errors: 1 },
    { code: "await tx.$executeRaw`UPDATE r SET failed_at = COALESCE(failed_at, NOW())`;", errors: 1 },
    { code: "await db.$queryRaw`SELECT * FROM t WHERE day = current_date`;", errors: 1 },
    { code: "await db.$queryRaw`SELECT created_at::date FROM t`;", errors: 1 },
  ],
});

// The baseline: a file at its allowance passes, over it reports every hit, under it asks for a lower entry.
delete process.env.TIME_BASELINE;
const dir = mkdtempSync(path.join(tmpdir(), "time-baseline-"));
try {
  const baseline = path.join(dir, "baseline.json");
  writeFileSync(baseline, JSON.stringify({ "no-server-zone": { "checkin-app/src/lib/example.ts": 2 } }));
  const at = { filename: inApp, options: [{ baseline }] };
  tester.run("no-server-zone baseline", rule, {
    valid: [{ ...at, code: "d.getDay(); d.getDay();" }],
    invalid: [
      { ...at, code: "d.getDay(); d.getDay(); d.getDay();", errors: [1, 2, 3].map(() => ({ message: /may have 2, it has 3/ })) },
      { ...at, code: "d.getDay();", errors: [{ message: /has 1 of its 2 allowed; lower its entry/ }] },
      { ...at, code: "d.getUTCDay();", errors: [{ message: /has 0 of its 2 allowed/ }] },
      { ...at, filename: inPackage, code: "d.getDay();", errors: 1 },
    ],
  });
} finally {
  rmSync(dir, { recursive: true });
}
console.log("test-eslint-plugin-time: ok");
