// Operator script: pulls each receipt file out of the split messages and records its type.
// Run by hand: npx tsx packages/receipt/scripts/prep-files.ts --mail <dir of .eml> --out <dir> [--ignore-hashes <file>] [--keep-inline]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import PostalMime from "postal-mime";
import { ACCEPTED_TYPES, checkReceiptFile, MAX_FILE_BYTES } from "../src/lib/file-type";

/** postal-mime's nesting limit, so a hostile message cannot recurse without end. */
const MAX_DEPTH = 32;
/** A body with fewer non-space characters than this holds no receipt worth a model call. */
const MIN_BODY_CHARS = 10;

const EXTENSION: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
};

/** One file the OCR batch reads; `unitId` becomes the import's `importSourceId`. */
export interface PrepUnit {
  unitId: string;
  messageId: string;
  kind: "body" | "file";
  /** Relative to the prep directory. */
  path: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  subject: string;
  date: string;
}

export interface PrepSkip {
  messageId: string;
  part: string;
  reason: string;
}

export interface PrepManifest {
  units: PrepUnit[];
  skipped: PrepSkip[];
}

/** The type the bytes really are, checked by content; null when the library does not accept it. */
export function sniffType(bytes: Buffer): string | null {
  for (const type of ACCEPTED_TYPES) {
    if (type !== "text/plain" && checkReceiptFile(bytes, type).ok) return type;
  }
  return null;
}

/** A body that is only links and "see attached" carries nothing to read. */
export function bodyHasContent(text: string): boolean {
  const stripped = text
    .replace(/<https?:\/\/[^>]*>/gi, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/^[ \t]*see\s+attached[ \t]*[.!,:;-]*[ \t]*$/gim, "");
  return stripped.replace(/\s/g, "").length >= MIN_BODY_CHARS;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

interface PrepOptions {
  ignoreHashes?: ReadonlySet<string>;
  keepInline?: boolean;
}

interface PreparedFile {
  unit: PrepUnit;
  bytes: Buffer;
}

/** The receipt files in one message: its text body and each attachment the library accepts. */
export async function prepMessage(messageId: string, raw: Buffer, opts: PrepOptions = {}): Promise<{ files: PreparedFile[]; skipped: PrepSkip[] }> {
  const email = await PostalMime.parse(raw, { forceRfc822Attachments: true, attachmentEncoding: "arraybuffer", maxNestingDepth: MAX_DEPTH });
  const subject = email.subject ?? "";
  const date = email.date ?? "";
  const files: PreparedFile[] = [];
  const skipped: PrepSkip[] = [];
  const seen = new Set<string>();

  const add = (bytes: Buffer, mimeType: string, kind: PrepUnit["kind"]) => {
    const hash = sha256(bytes);
    if (seen.has(hash)) return;
    seen.add(hash);
    // Named by content, so a re-run with other skip options gives each file the same id.
    const key = hash.slice(0, 16);
    const path = join("files", messageId, `${key}${EXTENSION[mimeType]}`);
    files.push({ bytes, unit: { unitId: `${messageId}:${key}`, messageId, kind, path, mimeType, bytes: bytes.length, sha256: hash, subject, date } });
  };

  if (email.text && bodyHasContent(email.text)) add(Buffer.from(email.text, "utf-8"), "text/plain", "body");

  email.attachments.forEach((a, i) => {
    const part = a.filename || `part ${i + 1}`;
    const bytes = typeof a.content === "string" ? Buffer.from(a.content) : Buffer.from(new Uint8Array(a.content));
    const skip = (reason: string) => skipped.push({ messageId, part, reason });
    if (a.mimeType === "message/rfc822") return skip("a forwarded message; split it out and prepare it on its own");
    if (bytes.length === 0) return skip("empty");
    if (bytes.length > MAX_FILE_BYTES) return skip("over 10 MB");
    const type = a.mimeType === "text/plain" && checkReceiptFile(bytes, "text/plain").ok ? "text/plain" : sniffType(bytes);
    if (!type) return skip(`not a type a receipt may have (${a.mimeType})`);
    if (!opts.keepInline && a.contentId && a.disposition !== "attachment" && type.startsWith("image/")) return skip("an image embedded in the message's HTML");
    if (opts.ignoreHashes?.has(sha256(bytes))) return skip("on the ignore list");
    add(bytes, type, "file");
  });
  return { files, skipped };
}

/** Prepares every `.eml` in `mailDir` into `outDir`, writing the files and `manifest.json`. */
export async function prepMailDir(mailDir: string, outDir: string, opts: PrepOptions = {}): Promise<PrepManifest> {
  const manifest: PrepManifest = { units: [], skipped: [] };
  for (const name of readdirSync(mailDir).filter((f) => f.endsWith(".eml")).sort()) {
    const messageId = basename(name, ".eml");
    const { files, skipped } = await prepMessage(messageId, readFileSync(join(mailDir, name)), opts);
    for (const { unit, bytes } of files) {
      mkdirSync(join(outDir, "files", messageId), { recursive: true });
      writeFileSync(join(outDir, unit.path), bytes);
      manifest.units.push(unit);
    }
    manifest.skipped.push(...skipped);
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

/** Image hashes found in at least `min` messages: likely logos, for the operator to review for an ignore list. */
export function repeatedImages(manifest: PrepManifest, min = 3): Record<string, number> {
  const messages = new Map<string, Set<string>>();
  for (const u of manifest.units) {
    if (u.mimeType.startsWith("image/")) messages.set(u.sha256, (messages.get(u.sha256) ?? new Set()).add(u.messageId));
  }
  return Object.fromEntries([...messages].filter(([, ids]) => ids.size >= min).map(([hash, ids]) => [hash, ids.size]));
}

/** The manifest prep-files wrote into `prepDir`. */
export function readManifest(prepDir: string): PrepManifest {
  return JSON.parse(readFileSync(join(prepDir, "manifest.json"), "utf-8")) as PrepManifest;
}

/** An ignore list is a JSON array of sha256 hashes, such as a logo every message carries. */
function readIgnoreHashes(path: string | undefined): Set<string> {
  if (!path || !existsSync(path)) return new Set();
  const list: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (!Array.isArray(list) || !list.every((h) => typeof h === "string")) throw new Error(`${path} must be a JSON array of sha256 hashes`);
  return new Set(list);
}

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { mail: { type: "string" }, out: { type: "string" }, "ignore-hashes": { type: "string" }, "keep-inline": { type: "boolean" } },
  });
  if (!values.mail || !values.out) throw new Error("usage: prep-files.ts --mail <dir> --out <dir> [--ignore-hashes <file>] [--keep-inline]");
  const manifest = await prepMailDir(values.mail, values.out, {
    ignoreHashes: readIgnoreHashes(values["ignore-hashes"]),
    keepInline: values["keep-inline"] ?? false,
  });
  const byType: Record<string, number> = {};
  for (const u of manifest.units) byType[u.mimeType] = (byType[u.mimeType] ?? 0) + 1;
  console.log(`files: ${manifest.units.length}  skipped parts: ${manifest.skipped.length}`);
  console.log(Object.entries(byType).sort().map(([k, v]) => `${k}: ${v}`).join("  "));
  console.log(`manifest: ${join(values.out, "manifest.json")}`);
  const repeated = repeatedImages(manifest);
  if (Object.keys(repeated).length > 0) {
    writeFileSync(join(values.out, "repeated-images.json"), JSON.stringify(repeated, null, 2));
    console.log(`${Object.keys(repeated).length} images recur across messages; review repeated-images.json for an ignore list`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
