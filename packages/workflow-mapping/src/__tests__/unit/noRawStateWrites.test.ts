/**
 * The sealed client refuses a received receipt's state through Prisma's model methods; raw SQL is
 * the one path it leaves open. No source file writes `received_receipts` with raw SQL that names
 * `state`: a receipt moves only through its machine.
 *
 * ponytail: a regex scan of each raw statement, not a SQL parser. Upgrade if a statement
 * builds its column list at runtime.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "../..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "generated" ? [] : sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Each raw statement in `text`: the template or string a `$executeRaw`/`$queryRaw` call is given. */
const RAW = /\$(?:execute|query)Raw(?:Unsafe)?\s*(?:<[^>]*>)?\s*(?:`([^`]*)`|\(\s*(?:`([^`]*)`|"([^"]*)"))/g;
const WRITES_STATE = /(?:update\s+"?received_receipts"?[\s\S]*\bset\b[\s\S]*\bstate\b|insert\s+into\s+"?received_receipts"?)/i;

function rawStateWrites(text: string): string[] {
  return [...text.matchAll(RAW)].map((m) => m[1] ?? m[2] ?? m[3]).filter((sql) => WRITES_STATE.test(sql));
}

describe("raw SQL never writes a received receipt's state", () => {
  it("finds a raw write of the state, and passes a lock", () => {
    expect(rawStateWrites("tx.$executeRaw`UPDATE received_receipts SET state = ${s} WHERE id = ${id}`")).toHaveLength(1);
    expect(rawStateWrites('db.$executeRawUnsafe("insert into received_receipts (state) values ($1)", s)')).toHaveLength(1);
    expect(rawStateWrites("tx.$queryRaw`SELECT id FROM received_receipts WHERE id = ${id} FOR UPDATE`")).toEqual([]);
  });

  it("no source file has one", () => {
    const found = sources(SRC).flatMap((file) => rawStateWrites(readFileSync(file, "utf8")).map((sql) => `${relative(SRC, file)}: ${sql.trim()}`));
    expect(found).toEqual([]);
  });
});
