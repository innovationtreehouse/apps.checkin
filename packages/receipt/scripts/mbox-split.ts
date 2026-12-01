// Operator script: splits an exported mailbox (mbox) into one .eml file per message.
// Run by hand: npx tsx packages/receipt/scripts/mbox-split.ts <mbox> --out <dir> [--limit N] [--dry-run]
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const LF = 0x0a;
const FROM_LINE = Buffer.from("From ");
const ESCAPED_FROM = /^>+From /;

/** The mbox's messages, each without its "From " separator line and with mboxrd ">From " lines unescaped. */
export async function* messagesOf(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let carry = Buffer.alloc(0);
  let lines: Buffer[] = [];
  let previousBlank = true;
  let started = false;

  const take = (line: Buffer): Buffer | null => {
    const isSeparator = previousBlank && line.subarray(0, FROM_LINE.length).equals(FROM_LINE);
    previousBlank = line.toString("latin1").trim() === "";
    if (isSeparator) {
      const done = started ? Buffer.concat(lines) : null;
      lines = [];
      started = true;
      return done && done.length > 0 ? done : null;
    }
    if (!started) return null;
    const text = line.toString("latin1");
    lines.push(ESCAPED_FROM.test(text) ? line.subarray(1) : line);
    return null;
  };

  for await (const chunk of chunks) {
    let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let at = buf.indexOf(LF);
    while (at >= 0) {
      const message = take(buf.subarray(0, at + 1));
      if (message) yield message;
      buf = buf.subarray(at + 1);
      at = buf.indexOf(LF);
    }
    carry = Buffer.from(buf);
  }
  if (carry.length) {
    const message = take(carry);
    if (message) yield message;
  }
  if (started && lines.length) yield Buffer.concat(lines);
}

/** The message's Message-ID header, unfolded; empty when it has none. */
export function messageIdOf(message: Buffer): string {
  const end = message.indexOf("\n\n") >= 0 ? message.indexOf("\n\n") : message.indexOf("\r\n\r\n");
  const head = message.subarray(0, end >= 0 ? end : message.length).toString("latin1").replace(/\r?\n[ \t]+/g, " ");
  const match = head.match(/^message-id:[ \t]*(.*)$/im);
  return match ? match[1].trim() : "";
}

/** A file name stable across re-exports: the hash of the Message-ID, or of the bytes when there is none. */
export function stableIdOf(message: Buffer): string {
  const id = messageIdOf(message);
  return createHash("sha256").update(id ? `id:${id}` : message).digest("hex").slice(0, 16);
}

export interface SplitTally {
  messages: number;
  written: number;
  repeats: number;
}

/** Writes each message to `<outDir>/<stableId>.eml`; a message already there is counted as a repeat. */
export async function splitMbox(chunks: AsyncIterable<Buffer>, outDir: string, opts: { limit?: number; dryRun?: boolean } = {}): Promise<SplitTally> {
  const tally: SplitTally = { messages: 0, written: 0, repeats: 0 };
  const seen = new Set<string>();
  if (!opts.dryRun) mkdirSync(outDir, { recursive: true });
  for await (const message of messagesOf(chunks)) {
    if (opts.limit && tally.messages >= opts.limit) break;
    tally.messages++;
    const id = stableIdOf(message);
    const path = join(outDir, `${id}.eml`);
    if (seen.has(id) || existsSync(path)) {
      tally.repeats++;
      continue;
    }
    seen.add(id);
    if (!opts.dryRun) writeFileSync(path, message);
    tally.written++;
  }
  return tally;
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { out: { type: "string" }, limit: { type: "string" }, "dry-run": { type: "boolean" } },
  });
  const [mbox] = positionals;
  if (!mbox || !values.out) throw new Error("usage: mbox-split.ts <mbox> --out <dir> [--limit N] [--dry-run]");
  const dryRun = values["dry-run"] ?? false;
  const tally = await splitMbox(createReadStream(mbox), values.out, { limit: Number(values.limit ?? 0), dryRun });
  console.log(`messages: ${tally.messages}  written: ${tally.written}  already there: ${tally.repeats}${dryRun ? "  (dry run, nothing written)" : ""}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
