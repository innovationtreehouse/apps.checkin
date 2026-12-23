#!/usr/bin/env node
// Fails on environment target values committed to tracked files: a real email
// address, a Shopify store domain, or the organization's own domain. Those
// values come from settings (repo variables, env vars, the app's settings);
// tests, seeds and docs use example.com / example.org / example.net.
// Legitimate hits are listed, each with its reason, in env-literals-allowlist.txt.
//
// Usage: node scripts/check-env-literals.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const ALLOWLIST = 'scripts/env-literals-allowlist.txt';

const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const DOMAINS = [/[A-Za-z0-9-]+\.myshopify\.com/gi, /\b(?:[A-Za-z0-9-]+\.)*innovationtreehouse\.org/gi];

// Reserved names (RFC 2606 / 6761) and documented placeholders.
const SAFE_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost|users\.noreply\.github\.com)$/i;
const SAFE_EMAILS = new Set(['noreply@anthropic.com', 'git@github.com']);
const SAFE_STORES = new Set(['your-store.myshopify.com', 'example.myshopify.com']);

export function findLiterals(text) {
  const hits = [];
  const inEmail = []; // [start, end) of every address the email pass matched
  for (const m of text.matchAll(EMAIL)) {
    inEmail.push([m.index, m.index + m[0].length]);
    if (!SAFE_EMAIL_DOMAIN.test(m[1]) && !SAFE_EMAILS.has(m[0].toLowerCase())) hits.push(m[0]);
  }
  for (const re of DOMAINS) {
    for (const m of text.matchAll(re)) {
      if (inEmail.some(([s, e]) => m.index >= s && m.index < e)) continue;
      if (!SAFE_STORES.has(m[0].toLowerCase())) hits.push(m[0]);
    }
  }
  return hits;
}

// Each allowlist line is `<path> <literal> # <why>`; a line without a reason fails the check.
function readAllowlist() {
  const allowed = new Set();
  const bad = [];
  readFileSync(join(root, ALLOWLIST), 'utf8').split('\n').forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const [entry, why] = t.split(/\s+#\s*/, 2);
    const [path, literal] = entry.trim().split(/\s+/);
    if (!path || !literal || !why) bad.push(`${ALLOWLIST}:${i + 1}: needs "<path> <literal> # <why>"`);
    else allowed.add(`${path} ${literal.toLowerCase()}`);
  });
  return { allowed, bad };
}

function main() {
  const { allowed, bad } = readAllowlist();
  const used = new Set();
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const hits = [];
  for (const file of files) {
    if (file === ALLOWLIST) continue;
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue; // a tracked file deleted in the working tree
    }
    if (text.includes('\0')) continue;
    text.split('\n').forEach((line, i) => {
      for (const lit of findLiterals(line)) {
        const key = `${file} ${lit.toLowerCase()}`;
        if (allowed.has(key)) used.add(key);
        else hits.push(`${file}:${i + 1}: ${lit}`);
      }
    });
  }
  const stale = [...allowed].filter((k) => !used.has(k)).map((k) => `${ALLOWLIST}: no longer matches: ${k}`);
  const problems = [...bad, ...stale];
  if (hits.length) {
    console.error('Environment values committed to tracked files (use a setting, or example.com in tests and docs):');
    for (const h of hits) console.error(`  ${h}`);
    console.error(`A legitimate hit goes in ${ALLOWLIST} as "<path> <literal> # <why>".`);
  }
  for (const p of problems) console.error(p);
  if (hits.length || problems.length) process.exit(1);
  console.log(`check-env-literals: ${files.length} tracked files clean`);
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) main();
