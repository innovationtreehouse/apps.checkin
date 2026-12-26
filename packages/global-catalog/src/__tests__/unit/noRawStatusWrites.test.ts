/**
 * The sealed client refuses a machine's columns through Prisma's model methods. Two paths stay
 * open: raw SQL, and the unsealed client `db/index.ts` keeps for fixtures. No source file writes a
 * machine's table with raw SQL that names its columns, and none outside `db/` takes the unsealed client.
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
const TABLES = "(?:provisional_items|item_reference_proposals|conversion_challenges|reference_conflicts)";
const WRITES_STATUS = new RegExp(`(?:update\\s+"?${TABLES}"?[\\s\\S]*\\bset\\b[\\s\\S]*\\b(?:status|resolved_at|resolution)\\b|insert\\s+into\\s+"?${TABLES}"?)`, "i");
const UNSEALED = /\bgetPrisma\b|import\s*\{[^}]*\bprisma\b[^}]*\}\s*from\s*"[^"]*\/db(?:\/index)?"/;

const rawStatusWrites = (text: string): string[] => [...text.matchAll(RAW)].map((m) => m[1] ?? m[2] ?? m[3]).filter((sql) => WRITES_STATUS.test(sql));

describe("a machine's columns have no writer beside its machine", () => {
  it("finds a raw write of a status, and passes a lock", () => {
    expect(rawStatusWrites("tx.$executeRaw`UPDATE conversion_challenges SET status = ${s} WHERE id = ${id}`")).toHaveLength(1);
    expect(rawStatusWrites("tx.$executeRaw`UPDATE reference_conflicts SET resolved_at = now() WHERE id = ${id}`")).toHaveLength(1);
    expect(rawStatusWrites('db.$executeRawUnsafe("insert into provisional_items (status) values ($1)", s)')).toHaveLength(1);
    expect(rawStatusWrites("tx.$queryRaw`SELECT 1 FROM item_reference_proposals WHERE id = ${id} FOR UPDATE`")).toEqual([]);
  });

  it("no source file writes one with raw SQL", () => {
    const found = sources(SRC).flatMap((file) => rawStatusWrites(readFileSync(file, "utf8")).map((sql) => `${relative(SRC, file)}: ${sql.trim()}`));
    expect(found).toEqual([]);
  });

  it("no source file outside db/ takes the unsealed client", () => {
    expect(UNSEALED.test('import { initDb, prisma } from "../db";')).toBe(true);
    const found = sources(SRC).map((file) => relative(SRC, file)).filter((file) => !file.startsWith("db/") && file !== "index.ts" && UNSEALED.test(readFileSync(join(SRC, file), "utf8")));
    expect(found).toEqual([]);
  });
});
