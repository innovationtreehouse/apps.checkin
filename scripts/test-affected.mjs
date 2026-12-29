#!/usr/bin/env node
// Local per-area test runner (docs/ops/per-library-testing.md).
// Maps the files changed against a base ref to areas and runs only the light
// tiers for those areas, serially: the environment-literals check, the .github/scripts node tests, tsc, eslint (checkin and packages), vitest unit (no DB container),
// the related checkin jest unit tests, and the jest tests that read source from disk. Heavier tiers are opt-in and scoped
// to the area. CI still runs every suite; this never replaces it.
//
// Exit: 0 all ran and passed, 1 a step failed, 2 all passed but a cap skipped files, 3 refused.
//
// Usage: node scripts/test-affected.mjs [--base <ref>] [--db] [--flow] [--wide] [--dry-run]
//        node scripts/test-affected.mjs --all --yes
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const app = join(root, 'checkin-app');

// The libraries and their packages come from checkin-app/libraries.json. This
// table adds what that list does not hold: `key` names the library's security
// tests (src/security/__tests__/<key>-*.test.ts, tests/security/<key>Admission.test.ts),
// `checkin` the paths that wire it in, `flows` its flow tests.
const WIRING = {
  catalog: {
    key: 'catalog', flows: ['flow-tests/catalog.flow.test.ts'],
    checkin: ['src/lib/catalog/', 'src/lib/nav/sections/inventory.ts', 'src/app/catalog/', 'src/app/api/catalog/',
      'src/security/registry/catalog.ts', 'src/security/catalogSyntheticClassifications.ts'],
  },
  local_inventory: {
    key: 'inventory', flows: ['flow-tests/local-inventory.flow.test.ts'],
    checkin: ['src/lib/localInventory/', 'src/app/inventory/', 'src/app/api/inventory/',
      'src/security/registry/inventory.ts', 'src/security/inventorySyntheticClassifications.ts'],
  },
  income: {
    key: 'income', flows: ['flow-tests/income.flow.test.ts'],
    checkin: ['src/lib/income/', 'src/app/income/', 'src/app/api/income/',
      'src/security/registry/income.ts', 'src/security/incomeSyntheticClassifications.ts'],
  },
  expense: {
    key: 'expense', flows: ['flow-tests/expense.flow.test.ts'],
    checkin: ['src/lib/expense/', 'src/app/expense/', 'src/app/api/expense/',
      'src/security/registry/expense.ts', 'src/security/expenseSyntheticClassifications.ts'],
  },
  receipt: {
    key: 'receipt', flows: ['flow-tests/receipt.flow.test.ts', 'flow-tests/receipt-pipeline.flow.test.ts'],
    checkin: ['src/lib/receipt/', 'src/app/receipts/', 'src/app/api/receipts/',
      'src/security/registry/receipt.ts', 'src/security/receiptSyntheticClassifications.ts'],
  },
  workflow_mapping: {
    key: 'workflow', flows: ['flow-tests/workflow-mapping.flow.test.ts'],
    checkin: ['src/lib/workflowMapping/', 'src/app/api/workflow-mapping/',
      'src/security/registry/workflow.ts', 'src/security/workflowSyntheticClassifications.ts'],
  },
  bulk_donation: {
    key: 'donation', flows: ['flow-tests/bulk-donation.flow.test.ts'],
    checkin: ['src/lib/bulkDonation/', 'src/app/donations/', 'src/app/api/donations/',
      'src/security/registry/donation.ts', 'src/security/donationSyntheticClassifications.ts'],
  },
};

// Checkin paths whose change runs the whole security tier.
const SECURITY = [/^src\/security\//, /^src\/middleware\.ts$/, /^prisma\/schema\.prisma$/, /^tests\/security\//];
const SECURITY_TESTS = 'src/security/__tests__/|tests/security/';
// ponytail: fixed caps on related jest files; past them only the diff's own tests run, the rest is CI's unless --wide.
const UNIT_CAP = 80;
const INTEGRATION_CAP = 15;

// ---- args
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const baseIdx = argv.indexOf('--base');
const baseRef = baseIdx >= 0 ? argv[baseIdx + 1] : 'origin/main';
const known = new Set(['--base', '--db', '--flow', '--all', '--yes', '--wide', '--dry-run', baseRef]);
const unknown = argv.filter((a) => !known.has(a));
if (unknown.length) die(`unknown argument(s): ${unknown.join(' ')}`);
const opts = { db: flag('--db'), flow: flag('--flow'), all: flag('--all'), yes: flag('--yes'), wide: flag('--wide'), dry: flag('--dry-run') };

function die(msg) {
  console.error(`test:affected: ${msg}`);
  process.exit(3);
}
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);

// Heavy tiers must reach a real database: drop the light-run switch and fail if none comes up.
const requireDbEnv = () => {
  const env = { ...process.env, REQUIRE_DB: '1' };
  delete env.PG_TEST_HARNESS;
  return env;
};

// ---- --all: the full suites, only on explicit confirmation
if (opts.all) {
  console.log('Plan: npm run test:all (every jest unit test, every package and function vitest incl. DB containers).');
  if (!opts.yes) die('--all runs every suite on this machine. CI already does. Re-run with --all --yes to confirm.');
  if (opts.dry) process.exit(0);
  process.exit(spawnSync('npm', ['run', 'test:all'], { cwd: root, env: requireDbEnv(), stdio: 'inherit' }).status ?? 1);
}

// ---- changed files: committed since the merge base, plus staged, unstaged and untracked
const mergeBase = git('merge-base', baseRef, 'HEAD')[0];
const changed = [...new Set([...git('diff', '--name-only', mergeBase), ...git('ls-files', '--others', '--exclude-standard')])].sort();

// ---- workspaces and their reverse @checkin/* dependencies
const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const workspaces = rootPkg.workspaces.flatMap((glob) => {
  const [parent, pat] = glob.includes('/') ? glob.split('/') : ['.', glob];
  const re = new RegExp(`^${pat.replace('*', '.*')}$`);
  return readdirSync(join(root, parent), { withFileTypes: true })
    .filter((e) => e.isDirectory() && re.test(e.name) && existsSync(join(root, parent, e.name, 'package.json')))
    .map((e) => (parent === '.' ? e.name : `${parent}/${e.name}`));
}).map((dir) => {
  const json = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
  return {
    dir, name: json.name, library: json.library === true,
    prodDeps: Object.keys(json.dependencies ?? {}),
    deps: Object.keys({ ...json.dependencies, ...json.devDependencies }),
    vitest: existsSync(join(root, dir, 'vitest.config.ts')),
    typecheck: dir === 'checkin-app' || Boolean(json.scripts?.typecheck),
  };
});
const byDir = new Map(workspaces.map((w) => [w.dir, w]));
const LIBRARIES = JSON.parse(readFileSync(join(app, 'libraries.json'), 'utf8')).map(({ name, package: pkgName }) => {
  const wiring = WIRING[name];
  const pkg = workspaces.find((w) => w.name === pkgName)?.dir;
  if (!wiring || !pkg) die(`libraries.json entry "${name}" (${pkgName}) has no ${wiring ? 'workspace' : 'WIRING entry in scripts/test-affected.mjs'}.`);
  return { ...wiring, pkg };
});
// A dev dependency reaches only its direct consumer's tests; a runtime
// dependency also reaches that consumer's own consumers.
const consumersOf = (name, seen = new Set()) => {
  for (const w of workspaces) {
    if (w.deps.includes(name) && !seen.has(w.dir)) {
      seen.add(w.dir);
      if (w.prodDeps.includes(name)) consumersOf(w.name, seen);
    }
  }
  return seen;
};

// ---- classify
const areas = new Set(); // library keys
const touched = new Set(); // workspace dirs with a direct change
const fanOut = new Set(); // workspace dirs reached through a shared package
const appFiles = []; // changed checkin-app paths, relative to checkin-app/
let security = false;
const reachesApp = new Set(); // changed packages, and their consumers, on a runtime path into checkin-app
const other = [];
for (const file of changed) {
  const ws = workspaces.find((w) => file.startsWith(`${w.dir}/`));
  if (!ws) { other.push(file); continue; }
  touched.add(ws.dir);
  if (ws.dir === 'checkin-app') {
    const rel = file.slice('checkin-app/'.length);
    appFiles.push(rel);
    for (const lib of LIBRARIES) if (lib.checkin.some((p) => rel.startsWith(p))) areas.add(lib.key);
    if (SECURITY.some((re) => re.test(rel))) security = true;
    continue;
  }
  const lib = LIBRARIES.find((l) => l.pkg === ws.dir);
  if (lib) areas.add(lib.key);
  const consumers = consumersOf(ws.name);
  for (const c of consumers) fanOut.add(c);
  if (consumers.has('checkin-app')) for (const d of [ws.dir, ...consumers]) reachesApp.add(d);
}
// A .github/scripts/<name>.mjs script with a <name>.test.mjs beside it: either file's change runs that test.
const GH_SCRIPT = /^\.github\/scripts\/([^/]+?)(\.test)?\.mjs$/;
const ghScriptTest = (f) => {
  const name = f.match(GH_SCRIPT)?.[1];
  return name && existsSync(join(root, `.github/scripts/${name}.test.mjs`)) ? `.github/scripts/${name}.test.mjs` : null;
};
const ghScriptTests = [...new Set(other.map(ghScriptTest).filter(Boolean))].sort();
const unmapped = other.filter((f) => !ghScriptTest(f));
const libs = LIBRARIES.filter((l) => areas.has(l.key));
const reached = new Set([...touched, ...fanOut]);
const appReached = reached.has('checkin-app');

// ---- jest file lists (checkin-app)
// A library area runs the tests that live under its checkin paths, plus its
// key-named security tests. Related-test discovery runs only for checkin core
// files and for checkin importers of a changed shared package: through the
// registry and nav, a library file is related to most of the app.
const appExists = (rel) => existsSync(join(app, rel));
const inArea = (rel) => LIBRARIES.some((l) => l.checkin.some((p) => rel.startsWith(p)));
const coreFiles = appFiles.filter((f) => appExists(f) && /\.(t|j)sx?$/.test(f) && !inArea(f) && !SECURITY.some((re) => re.test(f)));
const appDeps = byDir.get('checkin-app').deps;
const libraryPkgs = new Set(LIBRARIES.map((l) => byDir.get(l.pkg)?.name));
const importedPkgs = [...reachesApp].map((d) => byDir.get(d).name).filter((n) => appDeps.includes(n) && !libraryPkgs.has(n));
const importers = importedPkgs.length
  ? spawnSync('git', ['grep', '-l', '-E', `from ['"](${importedPkgs.join('|')})(/|['"])`, '--', 'src'], { cwd: app, encoding: 'utf8' })
    .stdout.split('\n').filter(Boolean)
  : [];
const relatedInputs = [...new Set([...coreFiles, ...importers])];
const escape = (p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namePattern = [
  ...libs.flatMap((l) => l.checkin.map((p) => `/checkin-app/${escape(p)}`)),
  ...libs.map((l) => `src/security/__tests__/${l.key}-|tests/security/${l.key}Admission`),
  ...(security ? [SECURITY_TESTS] : []),
].join('|');

function listTests(script, extra) {
  const out = execFileSync('npm', ['run', '-s', script, '--', '--listTests', ...extra], { cwd: app, encoding: 'utf8', maxBuffer: 1 << 26 });
  return out.split('\n').filter((l) => l.startsWith('/')).map((l) => relative(app, l));
}
function jestList(script) {
  if (!appReached) return [];
  const files = new Set();
  if (relatedInputs.length) for (const f of listTests(script, ['--findRelatedTests', ...relatedInputs])) files.add(f);
  if (namePattern) for (const f of listTests(script, ['--testPathPatterns', namePattern])) files.add(f);
  return [...files].sort();
}

// Unit tests that read source from disk instead of importing it, which
// --findRelatedTests cannot see. They read checkin-app and packages/*, so any
// change there runs them, outside the cap.
const SCANNED_TREES = ['checkin-app/', 'packages/'];
const READS_DISK = /\b(readdirSync|readFileSync)\b/;
function scannerList() {
  if (!changed.some((f) => SCANNED_TREES.some((t) => f.startsWith(t)))) return [];
  return listTests('test', []).filter((f) => READS_DISK.test(readFileSync(join(app, f), 'utf8'))).sort();
}

// ---- plan
const steps = [];
const add = (label, cmd, args, cwd, env) => steps.push({ label, cmd, args, cwd, env });
const strippedDbEnv = () => {
  const env = { ...process.env, PG_TEST_HARNESS: 'off' };
  for (const k of Object.keys(env)) if (/DATABASE_URL$/.test(k)) delete env[k];
  return env;
};

const scanners = scannerList();

// Repo-wide and instant, so it runs for any diff (docs/conventions.md, environment values).
add('environment literals', 'node', ['scripts/check-env-literals.mjs'], root);
for (const t of ghScriptTests) add(`node --test ${t}`, 'node', ['--test', t], root);

// Regenerates each workspace's Prisma clients when missing or older than the schema (CI generates them before tsc).
// Only the client generators and the one that edits their output run, so the committed security maps are never rewritten.
if (reached.size || scanners.length) {
  for (const w of workspaces) {
    const schema = join(root, w.dir, 'prisma/schema.prisma');
    if (!existsSync(schema)) continue;
    const generators = [...readFileSync(schema, 'utf8').matchAll(/generator\s+(\w+)\s*\{([^}]*)\}/g)];
    const strict = generators.filter(([, , body]) => /provider\s*=\s*"[^"]*strict-args-generator\.mjs"/.test(body)).map(([, name]) => name);
    const clients = generators
      .filter(([, , body]) => /provider\s*=\s*"prisma-client(-js)?"/.test(body))
      .map(([, name, body]) => ({ name, out: join(root, w.dir, 'prisma', body.match(/output\s*=\s*"([^"]+)"/)?.[1] ?? '') }));
    const stale = clients.some(({ out }) => !existsSync(join(out, 'client.ts')) || statSync(join(out, 'client.ts')).mtimeMs < statSync(schema).mtimeMs);
    if (stale) add(`prisma generate ${w.dir}`, 'npx', ['prisma', 'generate', ...[...clients.map((c) => c.name), ...strict].flatMap((name) => ['--generator', name])], join(root, w.dir));
  }
}
for (const dir of [...reached].sort()) {
  const w = byDir.get(dir);
  // Type-check only what CI type-checks: checkin and the workspaces with a typecheck script.
  if (w?.typecheck) add(`tsc ${dir}`, 'npx', ['tsc', '--noEmit', '-p', '.'], join(root, dir));
}
const lintFiles = appFiles.filter(appExists).filter((f) => /\.(t|j)sx?$|\.mjs$/.test(f));
if (lintFiles.length) add('eslint (changed checkin-app files)', 'npx', ['eslint', '--max-warnings', '0', '--no-warn-ignored', ...lintFiles], app);
// CI lints every package from the root config (`npm run lint:packages`); its rules are per-file, so the changed files suffice.
const pkgLintFiles = changed.filter((f) => f.startsWith('packages/') && existsSync(join(root, f)) && /\.(c|m)?(t|j)sx?$/.test(f));
if (pkgLintFiles.length) add('eslint (changed packages/* files)', 'npx', ['eslint', '--max-warnings', '0', '--no-warn-ignored', ...pkgLintFiles], root);
if (touched.has('checkin-app') || touched.has('packages/pg-test-harness') || [...touched].some((d) => byDir.get(d)?.library)) {
  add('library boundaries', 'node', ['scripts/check-library-boundaries.mjs'], root);
}
for (const dir of [...reached].sort()) {
  if (byDir.get(dir)?.vitest) add(`vitest unit ${dir}`, 'npx', ['vitest', 'run'], join(root, dir), strippedDbEnv());
}

const changedApp = new Set(appFiles);
const skippedNotes = [];
// Past the cap, keeps only the diff's own files and notes what it skipped.
function capped(files, cap, kind) {
  if (files.length <= cap || opts.wide) return files;
  const own = files.filter((f) => changedApp.has(f));
  const skippedCount = files.filter((f) => !changedApp.has(f) && !scanners.includes(f)).length;
  skippedNotes.push(`${files.length} related ${kind} files exceed the local cap of ${cap}; skipped ${skippedCount}, ran the ${own.length} changed test file(s). CI runs the rest; --wide runs them here.`);
  return own;
}
const unit = [...new Set([...capped(jestList('test'), UNIT_CAP, 'jest unit'), ...scanners])].sort();
if (unit.length) {
  add(`jest unit (${unit.length} files, ${scanners.length} source scanners)`, 'npm', ['test', '--', '--ci', '--forceExit', '--runTestsByPath', ...unit], app);
}

if (opts.db) {
  for (const l of libs) {
    if (byDir.get(l.pkg)?.vitest) add(`vitest DB tier ${l.pkg} (Docker container)`, 'npx', ['vitest', 'run'], join(root, l.pkg), requireDbEnv());
  }
  const integ = capped(jestList('test:integration'), INTEGRATION_CAP, 'integration');
  if (integ.length) {
    if (!process.env.DATABASE_URL && !opts.dry) die('--db needs DATABASE_URL pointing at a running Postgres (the integration tier clones a template DB from it).');
    add(`jest integration (${integ.length} files)`, 'npm', ['run', 'test:integration', '--', '--forceExit', '--runTestsByPath', ...integ], app);
  }
}

if (opts.flow) {
  const flows = libs.flatMap((l) => l.flows);
  if (flows.length && process.env.FLOW_BASE_URL) {
    add(`flow ${flows.join(' ')} against ${process.env.FLOW_BASE_URL}`, 'npm', ['run', 'test:flow', '--', '--runTestsByPath', ...flows], app);
  } else if (flows.length) {
    add(`flow ${flows.join(' ')} on the standalone stack (docker compose up, test, down -v)`, 'npm', ['run', 'test:flow:standalone'], app,
      { ...process.env, FLOW_ARGS: `--runTestsByPath ${flows.join(' ')}` });
  }
}

// ---- print, then run serially
console.log(`Base: ${baseRef} (${mergeBase.slice(0, 10)}), ${changed.length} changed file(s)`);
console.log(`Library areas: ${libs.map((l) => l.key).join(', ') || '(none)'}`);
console.log(`Workspaces changed: ${[...touched].sort().join(', ') || '(none)'}`);
console.log(`Fan-out consumers: ${[...fanOut].filter((d) => !touched.has(d)).sort().join(', ') || '(none)'}`);
console.log(`Security tier: ${security ? 'yes' : 'no'}`);
if (unmapped.length) console.log(`Not mapped to a test (docs, CI, deploy, scripts): ${unmapped.length} file(s)`);
if (opts.flow && !libs.some((l) => l.flows.length)) console.log('--flow: no flow test is mapped to these areas; CI runs the flow suite.');
console.log('\nPlan:');
steps.forEach((s, i) => {
  const args = s.args.length > 12 ? [...s.args.slice(0, 12), `… +${s.args.length - 12} more`] : s.args;
  console.log(`  ${i + 1}. ${s.label}\n     (cd ${relative(root, s.cwd) || '.'} && ${s.cmd} ${args.join(' ')})`);
});
if (!steps.length) console.log('  (nothing to run)');
if (unit.length) console.log(`\njest unit files (* = source scanner):\n  ${unit.map((f) => `${scanners.includes(f) ? '*' : ' '} ${f}`).join('\n  ')}`);
const skipped = skippedNotes.join(' ');
if (skipped) console.log(`\nSkipped: ${skipped}`);
if (opts.dry) process.exit(skipped ? 2 : 0);

// A worktree with no install of its own resolves packages from a node_modules above it, whose
// workspace links point at another checkout's source. Links this checkout's workspaces, as npm install does.
if (!existsSync(join(root, 'node_modules/.package-lock.json'))) {
  let up = dirname(root);
  while (!existsSync(join(up, 'node_modules')) && up !== dirname(up)) up = dirname(up);
  if (!existsSync(join(up, 'node_modules'))) die(`no node_modules here or above ${root}. Run \`npm ci\` at the repo root.`);
  for (const w of workspaces) {
    const link = join(root, 'node_modules', w.name);
    if (lstatSync(link, { throwIfNoEntry: false })) continue;
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(relative(dirname(link), join(root, w.dir)), link);
  }
  const lock = (d) => (existsSync(join(d, 'package-lock.json')) ? readFileSync(join(d, 'package-lock.json'), 'utf8') : '');
  console.log(`\nWorkspace packages: linked to this checkout. Third-party packages: ${join(up, 'node_modules')}.`);
  if (lock(up) !== lock(root)) {
    console.log('  Its package-lock.json differs from this checkout\'s, so a dependency error may be an install mismatch: `npm ci` at the repo root gives this checkout its own.');
  }
}

const results = [];
const t0 = Date.now();
for (const s of steps) {
  console.log(`\n▶ ${s.label}`);
  const t = Date.now();
  const r = spawnSync(s.cmd, s.args, { cwd: s.cwd, env: s.env ?? process.env, stdio: 'inherit' });
  results.push({ label: s.label, ok: r.status === 0, secs: (Date.now() - t) / 1000 });
}
console.log('\nSummary:');
for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.secs.toFixed(1)}s  ${r.label}`);
console.log(`  total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (skipped) console.log(`  SKIPPED  ${skipped}`);
process.exit(results.some((r) => !r.ok) ? 1 : skipped ? 2 : 0);
