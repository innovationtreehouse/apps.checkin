// The baseline ratchet the local ESLint plugins share.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const repoPath = (file) => path.relative(REPO, file).split(path.sep).join("/");

/**
 * A ratchet for code a rule doesn't hold yet: the `baseline` file (repo-relative) maps a
 * repo-relative path to the hits it may still have. A file within its allowance reports
 * nothing; a file over it reports every hit; a file under it reports once, so an
 * allowance only shrinks. `off` ignores the file, to list every hit.
 */
export function withBaseline(context, rule, off, report) {
  const file = repoPath(context.filename);
  const baselinePath = off ? null : context.options[0]?.baseline;
  const allowed = baselinePath ? (loadBaseline(path.resolve(REPO, baselinePath))[rule]?.[file] ?? 0) : 0;
  const hits = [];
  return {
    hit(node, message) {
      hits.push({ node, message });
    },
    done(program) {
      if (hits.length > allowed) {
        for (const h of hits) report({ node: h.node, message: allowed ? `${h.message} (this file may have ${allowed}, it has ${hits.length})` : h.message });
      } else if (hits.length < allowed) {
        report({ node: program, message: `${rule}: this file now has ${hits.length} of its ${allowed} allowed; lower its entry in the baseline to ${hits.length}.` });
      }
    },
  };
}
const baselines = new Map();
function loadBaseline(p) {
  if (!baselines.has(p)) baselines.set(p, JSON.parse(readFileSync(p, "utf8")));
  return baselines.get(p);
}

/** The options of a rule that takes a baseline. */
export const baselineSchema = [{ type: "object", properties: { baseline: { type: "string" } }, additionalProperties: false }];
