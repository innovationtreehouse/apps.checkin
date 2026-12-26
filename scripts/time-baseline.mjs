#!/usr/bin/env node
// Writes scripts/time-baseline.json from ESLint's JSON output: the no-server-zone hits
// each file still has. Run with the baseline off so every hit is counted:
//   TIME_BASELINE=off npx eslint -f json checkin-app/src packages | node scripts/time-baseline.mjs
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RULE = "time/no-server-zone";
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const counts = {};
for (const result of JSON.parse(readFileSync(0, "utf8"))) {
  const hits = result.messages.filter((m) => m.ruleId === RULE).length;
  if (hits) counts[path.relative(repo, result.filePath).split(path.sep).join("/")] = hits;
}
const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(path.join(repo, "scripts/time-baseline.json"), `${JSON.stringify({ "no-server-zone": sorted }, null, 2)}\n`);
console.log(`time-baseline: ${Object.values(sorted).reduce((a, b) => a + b, 0)} hits in ${Object.keys(sorted).length} files`);
