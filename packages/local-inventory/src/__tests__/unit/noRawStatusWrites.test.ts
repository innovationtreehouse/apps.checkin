/**
 * The sealed client refuses a provisional item's and a merge conflict's status through Prisma's model
 * methods; raw SQL is the one path it leaves open. No source file writes either table's `status` with
 * raw SQL: a row moves only through its machine.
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
const TABLE = String.raw`(?:"?public"?\.)?"?(?:provisional_items|inventory_merge_conflicts)"?`;
const WRITES_STATUS = new RegExp(String.raw`update\s+${TABLE}[\s\S]*\bset\b[\s\S]*\bstatus\b|insert\s+into\s+${TABLE}`, "i");

function rawStatusWrites(text: string): string[] {
  return [...text.matchAll(RAW)].map((m) => m[1] ?? m[2] ?? m[3]).filter((sql) => WRITES_STATUS.test(sql));
}

describe("raw SQL never writes a governed status", () => {
  it("finds a raw write of either status, and passes a lock", () => {
    expect(rawStatusWrites("tx.$executeRaw`UPDATE provisional_items SET status = ${s} WHERE id = ${id}`")).toHaveLength(1);
    expect(rawStatusWrites('db.$executeRawUnsafe("insert into inventory_merge_conflicts (status) values ($1)", s)')).toHaveLength(1);
    expect(rawStatusWrites("tx.$queryRaw`SELECT id FROM provisional_items WHERE org_id = ${orgId} FOR UPDATE`")).toEqual([]);
  });

  it("no source file has one", () => {
    const found = sources(SRC).flatMap((file) => rawStatusWrites(readFileSync(file, "utf8")).map((sql) => `${relative(SRC, file)}: ${sql.trim()}`));
    expect(found).toEqual([]);
  });
});
