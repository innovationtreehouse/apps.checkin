#!/usr/bin/env node
// Fails when a patch release (vX.Y.Z, Z > 0) would ship a migration that drops a
// table or column (DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md rule 3).
//
//   check-release-drops.mjs --release <tag>    the tag is checked out; vX.Y.0 passes
//   check-release-drops.mjs --line rel/X.Y     a PR into a release line; no vX.Y.* tag yet passes
//   check-release-drops.mjs --warn <base-ref>  a PR to main: warns, never fails
//
// A drop is DROP TABLE, or an ALTER TABLE action DROP [COLUMN]. A column the same
// migration adds back to the same table under the same name and type is not a drop;
// its old type comes from the chain before the drop, and an unknown one counts as a drop.
// Any other statement that holds DROP TABLE or DROP COLUMN (a DO block, an EXECUTE) counts as a drop.
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const MIGRATIONS = /^((?:checkin-app|packages\/[^/]+)\/prisma\/migrations)\/([^/]+)\/migration\.sql$/;
const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)`;
const QNAME = String.raw`(?:${IDENT}\.)?(${IDENT})`;

const unquote = (id) => (id.startsWith('"') ? id.slice(1, -1) : id.toLowerCase());
const normType = (t) => t.replace(/\s+/g, ' ').replace(/ ?([(),]) ?/g, '$1').trim().toUpperCase();

// Top-level comma split: commas inside parentheses (types, CHECKs) stay put.
function splitTop(s) {
  const out = [];
  let depth = 0, quoted = false, cur = '';
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch === '(') depth++;
    if (!quoted && ch === ')') depth--;
    if (!quoted && depth === 0 && ch === ',') { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// The type is everything after the column name up to its first constraint keyword.
const typeOf = (rest) =>
  normType(rest.split(/\s+(?=(?:NOT\s+NULL|NULL|DEFAULT|GENERATED|PRIMARY|REFERENCES|UNIQUE|CHECK|COLLATE|CONSTRAINT)\b)/i)[0]);

// One migration's SQL as an ordered list of the events that change a column's existence or type.
function parseEvents(sql) {
  const events = [];
  const text = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  for (const raw of text.split(';')) {
    const stmt = raw.replace(/\s+/g, ' ').trim();
    const before = events.length;
    let m;
    if ((m = stmt.match(/^DROP TABLE (?:IF EXISTS )?(.*?)(?: CASCADE| RESTRICT)?$/i))) {
      for (const t of splitTop(m[1])) events.push({ kind: 'dropTable', table: unquote(t.split('.').pop()) });
    } else if ((m = stmt.match(new RegExp(String.raw`^CREATE TABLE (?:IF NOT EXISTS )?${QNAME} \((.*)\)$`, 'i')))) {
      const table = unquote(m[1]);
      for (const def of splitTop(m[2])) {
        const d = def.match(new RegExp(String.raw`^(${IDENT}) (.+)$`));
        if (d && !/^(CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE|LIKE)$/i.test(d[1])) {
          events.push({ kind: 'add', table, col: unquote(d[1]), type: typeOf(d[2]) });
        }
      }
    } else if ((m = stmt.match(new RegExp(String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${QNAME} (.*)$`, 'i')))) {
      const table = unquote(m[1]);
      const body = m[2];
      if ((m = body.match(new RegExp(String.raw`^RENAME (?:COLUMN )?(${IDENT}) TO (${IDENT})$`, 'i'))) && !/^CONSTRAINT$/i.test(m[1])) {
        events.push({ kind: 'renameCol', table, col: unquote(m[1]), to: unquote(m[2]) });
        continue;
      }
      if ((m = body.match(new RegExp(String.raw`^RENAME TO (${IDENT})$`, 'i')))) {
        events.push({ kind: 'renameTable', table, to: unquote(m[1]) });
        continue;
      }
      for (const action of splitTop(body)) {
        let a;
        if ((a = action.match(new RegExp(String.raw`^DROP (?:COLUMN )?(?:IF EXISTS )?(${IDENT})`, 'i'))) && !/^CONSTRAINT$/i.test(a[1])) {
          events.push({ kind: 'dropCol', table, col: unquote(a[1]) });
        } else if ((a = action.match(new RegExp(String.raw`^ADD (?:COLUMN )?(?:IF NOT EXISTS )?(${IDENT}) (.+)$`, 'i'))) && !/^(CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)$/i.test(a[1])) {
          events.push({ kind: 'add', table, col: unquote(a[1]), type: typeOf(a[2]) });
        } else if ((a = action.match(new RegExp(String.raw`^ALTER (?:COLUMN )?(${IDENT}) (?:SET DATA )?TYPE (.+?)(?: USING .*)?$`, 'i')))) {
          events.push({ kind: 'add', table, col: unquote(a[1]), type: typeOf(a[2]) });
        }
      }
    }
    if (/\bDROP (TABLE|COLUMN)\b/i.test(stmt) && !events.slice(before).some((e) => e.kind.startsWith('drop'))) {
      events.push({ kind: 'dropUnparsed', stmt });
    }
  }
  return events;
}

// Replays one migration's events onto `cols` (table.col → type) and returns its drops.
function applyMigration(cols, events) {
  const drops = [];
  events.forEach((e, i) => {
    const key = `${e.table}.${e.col}`;
    if (e.kind === 'dropTable') {
      drops.push(`table "${e.table}"`);
      for (const k of [...cols.keys()]) if (k.startsWith(`${e.table}.`)) cols.delete(k);
    } else if (e.kind === 'dropCol') {
      const old = cols.get(key);
      const readd = events.slice(i + 1).find((x) => x.kind === 'add' && x.table === e.table && x.col === e.col);
      if (!(readd && old && readd.type === old)) drops.push(`column "${e.table}"."${e.col}"`);
      cols.delete(key);
    } else if (e.kind === 'dropUnparsed') {
      drops.push(`in a statement it can't read: "${e.stmt.slice(0, 80)}"`);
    } else if (e.kind === 'add') {
      cols.set(key, e.type);
    } else if (e.kind === 'renameCol') {
      const t = cols.get(key);
      cols.delete(key);
      if (t) cols.set(`${e.table}.${e.to}`, t);
    } else if (e.kind === 'renameTable') {
      for (const [k, t] of [...cols]) {
        if (k.startsWith(`${e.table}.`)) { cols.delete(k); cols.set(`${e.to}.${k.slice(e.table.length + 1)}`, t); }
      }
    }
  });
  return drops;
}

// Every drop in the migrations changed between prev and head, replayed over each chain's history at head.
function findDrops(prev, head) {
  const changed = git('diff', '--name-only', '--no-renames', '--diff-filter=AM', prev, head)
    .split('\n').map((f) => f.match(MIGRATIONS)).filter(Boolean);
  const found = [];
  for (const chain of new Set(changed.map((m) => m[1]))) {
    const wanted = new Set(changed.filter((m) => m[1] === chain).map((m) => m[2]));
    const dirs = git('ls-tree', '-d', '--name-only', `${head}:${chain}`).split('\n').filter(Boolean).sort();
    const cols = new Map();
    for (const dir of dirs) {
      const file = `${chain}/${dir}/migration.sql`;
      let sql;
      try { sql = git('show', `${head}:${file}`); } catch { continue; }
      const drops = applyMigration(cols, parseEvents(sql));
      if (wanted.has(dir)) for (const what of drops) found.push({ file, what });
    }
  }
  return found;
}

const tagsMerged = (pattern, ref) =>
  git('tag', '--list', pattern, '--merged', ref, '--sort=-v:refname').split('\n').filter(Boolean);

function main([mode, arg]) {
  let prev, head = 'HEAD', level = 'error';
  if (mode === '--release') {
    const m = arg?.match(/^v(\d+)\.(\d+)\.(\d+)/);
    if (!m) throw new Error(`'${arg}' is not vMAJOR.MINOR.PATCH`);
    if (m[3] === '0') return console.log(`${arg} is a .0 release — a drop may ship.`), 0;
    prev = tagsMerged('v*', arg).find((t) => t !== arg);
    if (!prev) return console.log(`::error::${arg} is a patch release with no earlier v* tag in its history.`), 1;
    head = arg;
  } else if (mode === '--line') {
    const m = arg?.match(/^rel\/(\d+)\.(\d+)$/);
    if (!m) throw new Error(`'${arg}' is not rel/MAJOR.MINOR`);
    prev = tagsMerged(`v${m[1]}.${m[2]}.*`, 'HEAD')[0];
    if (!prev) return console.log(`${arg} has no release yet — its next release is .0, so a drop may ship.`), 0;
  } else if (mode === '--warn') {
    if (!arg) throw new Error('--warn needs a base ref');
    prev = git('merge-base', arg, 'HEAD').trim();
    level = 'warning';
  } else {
    throw new Error('usage: check-release-drops.mjs --release <tag> | --line rel/X.Y | --warn <base-ref>');
  }
  const drops = findDrops(prev, head);
  for (const { file, what } of drops) {
    console.log(level === 'error'
      ? `::error file=${file}::Drops ${what}. A table or column drop ships only in a vX.Y.0 release (DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md rule 3).`
      : `::warning file=${file}::Holds a drop, next .0 only: drops ${what}. Don't sync main into a release line while main holds it.`);
  }
  if (!drops.length) console.log(`No table or column drop in migrations since ${prev}.`);
  return level === 'error' && drops.length ? 1 : 0;
}

process.exit(main(process.argv.slice(2)));
