#!/usr/bin/env bash
# Runnable check for test-affected.mjs's refusals, source-scanner and .github/scripts test selection, the caps and the exit codes: builds a throwaway repo with a
# fake checkin-app and library, then asserts the exit code and message per case.
#
#   scripts/test-test-affected.sh
set -uo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/test-affected.mjs"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
# A planned step that runs hits this stub, never a real tool; it fails unless NPX_EXIT=0.
mkdir -p "$T/bin"; printf '#!/bin/sh\necho "npx ran: $*"; exit ${NPX_EXIT:-1}\n' > "$T/bin/npx"; chmod +x "$T/bin/npx"

# setup <libraries.json body>
setup() {
  rm -rf "$T/repo"; mkdir -p "$T/node_modules" "$T/repo/scripts" "$T/repo/checkin-app/src/lib/catalog" "$T/repo/packages/catalog"
  cd "$T/repo" || fail "cd $T/repo"
  cp "$SCRIPT" scripts/test-affected.mjs
  cp "$(dirname "$SCRIPT")/check-env-literals.mjs" scripts/
  touch scripts/env-literals-allowlist.txt
  cp "$(dirname "$SCRIPT")"/check-{library-boundaries,core-areas}.mjs scripts/
  mkdir -p checkin-app/prisma; echo 'model Person { id Int @id }' > checkin-app/prisma/schema.prisma
  echo '{"name":"root","workspaces":["checkin-app","packages/*"]}' > package.json
  # The fake jest scripts answer --listTests with every catalog test file, and pass when run.
  echo "const d = 'src/lib/catalog/'; for (const f of require('fs').readdirSync(d)) if (f.endsWith('.test.ts')) console.log(process.cwd() + '/' + d + f)" \
    > checkin-app/list-tests.js
  echo '{"name":"checkin-app","scripts":{"test":"node list-tests.js","test:integration":"node list-tests.js"},"dependencies":{"@x/catalog":"*"}}' \
    > checkin-app/package.json
  echo '{"name":"@x/catalog","library":true}' > packages/catalog/package.json
  echo "$1" > checkin-app/libraries.json
  echo "import { readFileSync } from 'node:fs';" > checkin-app/src/lib/catalog/a.test.ts
  git init -q -b main . && git add -A && git -c user.name=t -c user.email=t@t commit -qm base
  echo 'export const a = 1;' > checkin-app/src/lib/catalog/a.ts
}

# expect <code> <label> <args...>: runs with DATABASE_URL unset
expect() {
  local want=$1 label=$2; shift 2
  out=$(env -u DATABASE_URL PATH="$T/bin:$PATH" node scripts/test-affected.mjs --base main "$@" 2>&1); code=$?
  [ "$code" -eq "$want" ] || fail "$label: exit $code, want $want
$out"
  echo "ok: $label"
}

CATALOG='[{"name":"catalog","package":"@x/catalog"}]'

setup '[{"name":"catalog","package":"@x/catalog"},{"name":"newlib","package":"@x/catalog"}]'
expect 3 "a libraries.json entry with no WIRING entry is refused"
grep -qF 'libraries.json entry "newlib" (@x/catalog) has no WIRING entry in scripts/test-affected.mjs.' <<<"$out" \
  || fail "message names the entry and the table: $out"

setup '[{"name":"catalog","package":"@x/missing"}]'
expect 3 "a libraries.json entry with no workspace is refused"
grep -qF 'libraries.json entry "catalog" (@x/missing) has no workspace.' <<<"$out" || fail "message names the package: $out"

setup "$CATALOG"
expect 0 "--dry-run --db without DATABASE_URL prints the plan" --dry-run --db
grep -qF 'jest integration (1 files)' <<<"$out" || fail "plan lists the integration tier: $out"
grep -qF 'jest unit (1 files, 1 source scanners)' <<<"$out" || fail "plan counts the source scanner: $out"
grep -qF '* src/lib/catalog/a.test.ts' <<<"$out" || fail "plan marks the source scanner: $out"

setup "$CATALOG"
rm checkin-app/src/lib/catalog/a.ts; echo '# notes' > NOTES.md
expect 0 "a change outside checkin-app and packages runs no source scanner" --dry-run
grep -qF 'source scanner' <<<"$out" && fail "a scanner ran for a root-only change: $out"

setup "$CATALOG"
expect 3 "--db without DATABASE_URL is refused before anything runs" --db
grep -qF -- '--db needs DATABASE_URL' <<<"$out" || fail "message names DATABASE_URL: $out"
grep -qF '▶' <<<"$out" && fail "a step ran before the refusal: $out"

# 81 committed tests plus a changed one pass both caps.
setup "$CATALOG"
for i in $(seq 1 81); do echo 'test("x", () => {});' > "checkin-app/src/lib/catalog/b$i.test.ts"; done
git add -A && git -c user.name=t -c user.email=t@t commit -qm wide
echo 'test("c", () => {});' > checkin-app/src/lib/catalog/c.test.ts
expect 2 "--dry-run past the caps exits 2 and keeps the changed tests" --dry-run --db
grep -qF 'jest unit (2 files, 1 source scanners)' <<<"$out" || fail "plan keeps the changed test and the scanner: $out"
grep -qF '  src/lib/catalog/c.test.ts' <<<"$out" || fail "plan lists the changed test: $out"
grep -qF 'b1.test.ts' <<<"$out" && fail "plan kept an unchanged related test: $out"
grep -qF 'jest integration (1 files)' <<<"$out" || fail "plan keeps the changed integration file: $out"
grep -qF '83 related jest unit files exceed the local cap of 80; skipped 81, ran the 1 changed test file(s).' <<<"$out" \
  || fail "Skipped line counts the skipped and the changed files: $out"
NPX_EXIT=0 expect 2 "every step passes past the cap: exit 2"
grep -qF 'SKIPPED' <<<"$out" || fail "summary says SKIPPED: $out"
expect 1 "a failing step past the cap: exit 1, not 2"

# A .github/scripts script runs its own node test; one with no test file runs none.
setup "$CATALOG"
rm checkin-app/src/lib/catalog/a.ts; mkdir -p .github/scripts
echo 'export const one = 1;' > .github/scripts/foo.mjs
printf "import { test } from 'node:test';\nimport { one } from './foo.mjs';\ntest('one', () => { if (one !== 1) throw new Error('not one'); });\n" \
  > .github/scripts/foo.test.mjs
echo 'export const two = 2;' > .github/scripts/bar.mjs
git add -A && git -c user.name=t -c user.email=t@t commit -qm scripts
echo 'export const one = 1; // edited' > .github/scripts/foo.mjs; echo '// edited' >> .github/scripts/bar.mjs
expect 0 "a changed .github/scripts script plans its test" --dry-run
grep -qF 'node --test .github/scripts/foo.test.mjs' <<<"$out" || fail "plan runs the script's test: $out"
grep -qF 'bar.test.mjs' <<<"$out" && fail "planned a test that does not exist: $out"
grep -qF 'Not mapped to a test (docs, CI, deploy, scripts): 1 file(s)' <<<"$out" || fail "only the untested script is unmapped: $out"
git checkout -q .github/scripts; echo "// edited" >> .github/scripts/foo.test.mjs
expect 0 "a changed .github/scripts test runs, and passes"
grep -qF 'PASS' <<<"$out" && grep -qF 'node --test .github/scripts/foo.test.mjs' <<<"$out" || fail "the test ran: $out"
echo 'export const one = 2;' > .github/scripts/foo.mjs
expect 1 "a failing .github/scripts test: exit 1"

# Prisma: a missing client, then a client newer than its schema.
setup "$CATALOG"
mkdir -p packages/catalog/prisma
printf 'generator client {\n  provider = "prisma-client"\n  output = "../src/generated/prisma"\n}\ngenerator strictArgs {\n  provider = "node ../lifecycle/scripts/strict-args-generator.mjs"\n}\ngenerator security {\n  provider = "node x.js"\n}\n' \
  > packages/catalog/prisma/schema.prisma
expect 0 "a package with a schema and no client plans its prisma generate" --dry-run
grep -qF 'npx prisma generate --generator client --generator strictArgs)' <<<"$out" || fail "plan generates the client and strict-args generators only: $out"
mkdir -p packages/catalog/src/generated/prisma; touch packages/catalog/src/generated/prisma/client.ts
expect 0 "a client newer than its schema plans no prisma generate" --dry-run
grep -qF 'prisma generate' <<<"$out" && fail "planned a generate for a fresh client: $out"

# A checkout with no install of its own links its workspaces into its own node_modules.
setup "$CATALOG"
NPX_EXIT=0 expect 0 "a run links the workspaces"
[ "$(readlink node_modules/@x/catalog)" = "../../packages/catalog" ] || fail "@x/catalog links to this checkout's package: $(ls -l node_modules/@x)"
grep -qF "$(basename "$T")/node_modules." <<<"$out" || fail "run names where third-party packages come from: $out"
rm -rf "$T/node_modules"
expect 3 "no node_modules here or above is refused" --base main
grep -qF 'no node_modules here or above' <<<"$out" || fail "message names the missing install: $out"

echo "test-affected checks passed"
