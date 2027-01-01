#!/usr/bin/env node
// Runs the real eslint.config.mjs: only the listed files may import lib/membership/checkRejections.
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RULE = "@typescript-eslint/no-restricted-imports";
const eslint = new ESLint({ cwd, ruleFilter: ({ ruleId }) => ruleId === RULE });
const lib = "checkin-app/src/lib";

const hits = async (file, code) => {
  const [{ messages }] = await eslint.lintText(code, { filePath: path.join(cwd, file) });
  return messages.map((m) => m.message);
};

const alias = 'import { checkStanding } from "@/lib/membership/checkRejections";\nexport const x = checkStanding;\n';
const relative = 'import { loadCheckReviews } from "./checkRejections";\nexport const x = loadCheckReviews;\n';
const reexport = 'export { checkStanding } from "@/lib/membership/checkRejections";\n';
const typeOnly = 'import type { CheckStanding } from "@/lib/membership/checkRejections";\nexport type X = CheckStanding;\n';
const dateOnly = 'import { checkDateValid } from "@/lib/membership/checkStanding";\nexport const x = checkDateValid;\n';
const fixture = 'import { fixtureClient } from "@/lib/dev/fixtureClient";\nexport const x = fixtureClient;\n';

const refused = [
  [`${lib}/membership/positionCheck.ts`, alias],
  [`${lib}/membership/positionCheck.ts`, relative],
  [`${lib}/membership/positionCheck.ts`, reexport],
  // Blocks that set this rule again for their own files still carry the pattern.
  [`${lib}/membership/lifecycle.ts`, alias],
  [`${lib}/membership/rules/settleCheck.ts`, alias],
  ["checkin-app/src/app/membership/page.tsx", alias],
  ["checkin-app/src/app/api/membership/route.ts", alias],
];
for (const [file, code] of refused) {
  const messages = await hits(file, code);
  assert.equal(messages.length, 1, `${file} should be refused once`);
  assert.match(messages[0], /checkDateValid/, "the message names the date-only function");
}

const allowed = [
  [`${lib}/membership/review.ts`, alias],
  [`${lib}/membership/rules/settleCheck.ts`, typeOnly],
  [`${lib}/membership/positionCheck.ts`, dateOnly],
  [`${lib}/membership/__tests__/checkStanding.test.ts`, alias],
];
for (const [file, code] of allowed) assert.deepEqual(await hits(file, code), [], `${file} should be allowed`);

// A file that may read rejections still may not import the fixture client.
assert.equal((await hits(`${lib}/membership/review.ts`, fixture)).length, 1);

console.log("test-eslint-check-rejections: ok");
