// Operator script: reads each prepared file through `claude -p`, with the receipt library's OCR schema.
// Run by hand, with Claude Code installed and signed in: npx tsx packages/receipt/scripts/ocr-batch.ts --prep <dir> [--limit N] [--only <unitId>] [--force]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { OcrResult } from "../src/contract";
import { createClaudeReader, type ReadReceiptFile } from "./claude-ocr";
import { readManifest, type PrepUnit } from "./prep-files";

/** What the batch saved for one file. */
export interface OcrRecord {
  unitId: string;
  result: OcrResult;
}

export interface OcrTally {
  read: number;
  failed: number;
  cached: number;
  /** Set when a failure that is not the file's own stopped the run early. */
  stoppedBy?: string;
}

/** The saved reading of a unit, under the prep directory. */
export const ocrPathOf = (prepDir: string, unitId: string) => join(prepDir, "ocr", `${unitId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);

export function readOcrRecord(prepDir: string, unitId: string): OcrRecord | null {
  const path = ocrPathOf(prepDir, unitId);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as OcrRecord) : null;
}

/**
 * Reads each unit once. A reading or a refusal of the file is saved, so a re-run skips it unless
 * `force`; any other failure is not saved and stops the run naming the unit, since every later
 * call would fail the same way.
 */
export async function runOcrBatch(prepDir: string, units: readonly PrepUnit[], read: ReadReceiptFile, opts: { force?: boolean; log?: (line: string) => void } = {}): Promise<OcrTally> {
  const log = opts.log ?? (() => undefined);
  const tally: OcrTally = { read: 0, failed: 0, cached: 0 };
  mkdirSync(join(prepDir, "ocr"), { recursive: true });
  for (const unit of units) {
    const path = ocrPathOf(prepDir, unit.unitId);
    if (!opts.force && existsSync(path)) {
      tally.cached++;
      continue;
    }
    const result = await read(resolve(prepDir, unit.path));
    if (!result.success && result.kind !== "data") {
      tally.stoppedBy = `${unit.unitId}: ${result.error}`;
      log(`stopped at ${unit.unitId}: ${result.error}`);
      break;
    }
    const record: OcrRecord = { unitId: unit.unitId, result };
    writeFileSync(path, JSON.stringify(record, null, 2));
    if (result.success) {
      tally.read++;
      log(`read    ${unit.unitId}  ${result.data.lineItems.length} lines`);
    } else {
      tally.failed++;
      log(`refused ${unit.unitId}  ${result.error}`);
    }
  }
  return tally;
}

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { prep: { type: "string" }, limit: { type: "string" }, only: { type: "string" }, force: { type: "boolean" } },
  });
  if (!values.prep) throw new Error("usage: ocr-batch.ts --prep <dir> [--limit N] [--only <unitId>] [--force]");

  let units = readManifest(values.prep).units;
  if (values.only) units = units.filter((u) => u.unitId === values.only);
  const limit = Number(values.limit ?? 0);
  if (limit > 0) units = units.slice(0, limit);
  if (units.length === 0) throw new Error("No units to read; check --only, or run prep-files first");

  const tally = await runOcrBatch(values.prep, units, createClaudeReader(), { force: values.force ?? false, log: console.log });
  console.log(`read: ${tally.read}  refused: ${tally.failed}  already read: ${tally.cached}`);
  if (tally.stoppedBy) {
    console.error(`Stopped early. Fix the cause and run again; finished files are kept. ${tally.stoppedBy}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
