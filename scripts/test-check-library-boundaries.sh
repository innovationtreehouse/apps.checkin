#!/usr/bin/env bash
# Runnable check for check-library-boundaries.mjs's DB-client rule: builds a
# throwaway repo root with fake packages and asserts pass/fail per case.
#
#   scripts/test-check-library-boundaries.sh
set -uo pipefail
CHECK="$(cd "$(dirname "$0")" && pwd)/check-library-boundaries.mjs"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# pkg <dir> <package.json body>
pkg() { mkdir -p "$T/packages/$1/src"; echo "$2" > "$T/packages/$1/package.json"; }

reset() {
  rm -rf "$T/packages" "$T/checkin-app"
  mkdir -p "$T/checkin-app/prisma"
  echo 'model Person { id Int @id }' > "$T/checkin-app/prisma/schema.prisma"
  pkg plain '{"name":"@x/plain"}'
  pkg db-dep '{"name":"@x/db-dep","dependencies":{"@prisma/client":"*"}}'
  pkg db-schema '{"name":"@x/db-schema"}'
  mkdir -p "$T/packages/db-schema/prisma"; touch "$T/packages/db-schema/prisma/schema.prisma"
}

# expect <0|1> <label>
expect() {
  out=$(node "$CHECK" "$T" 2>&1); code=$?
  [ "$code" -eq "$1" ] || fail "$2: exit $code, want $1
$out"
  echo "ok: $2"
}

reset
pkg lib '{"name":"@x/lib","library":true,"dependencies":{"@x/plain":"*"}}'
echo "import { a } from '@x/plain';" > "$T/packages/lib/src/index.ts"
expect 0 "library on a plain shared package passes"

reset
pkg lib '{"name":"@x/lib","library":true,"dependencies":{"@x/db-dep":"*"}}'
expect 1 "library depending on a shared package with @prisma/client fails"
grep -q "@x/db-dep holds a database client; reach that data through a port that checkin binds" <<<"$out" \
  || fail "message names the package and the port: $out"

reset
pkg lib '{"name":"@x/lib","library":true,"devDependencies":{"@x/db-schema":"*"}}'
expect 1 "library devDepending on a shared package with a prisma schema fails"

reset
pkg lib '{"name":"@x/lib","library":true}'
echo "import { getPrisma } from '@x/db-dep/client';" > "$T/packages/lib/src/index.ts"
expect 1 "library importing a DB-client shared package (undeclared) fails"

reset
pkg pg-dep '{"name":"@x/pg-dep","dependencies":{"pg":"*"}}'
pkg lib '{"name":"@x/lib","library":true,"dependencies":{"@x/pg-dep":"*"}}'
expect 1 "library depending on a shared package with plain pg fails"

# The core areas of checkin-app/src: household is in `people`, below `membership`.
LIB=checkin-app/src/lib
LOW=$LIB/household/b.ts; HIGH=$LIB/membership/a.ts
core_reset() {
  reset
  rm -rf "$T/scripts"
  mkdir -p "$T/scripts" "$T/$LIB/household/__tests__" "$T/$LIB/membership"
  echo "export type A = 1;" > "$T/$HIGH"
  echo "export const b = 1;" > "$T/$LOW"
}
allow() { echo "{\"$LOW > $HIGH\":$1}" > "$T/scripts/core-area-exceptions.json"; }

core_reset
echo "import { b } from '../household/b';" > "$T/$HIGH"
expect 0 "a core area importing one before it passes"

core_reset
echo "import type { A } from '@/lib/membership/a';" > "$T/$LOW"
expect 1 "a core area importing a type from a later one fails"
grep -qF "$LOW > $HIGH (people may not import membership: move the shared code" <<<"$out" \
  || fail "message names the import, the areas and the fix: $out"
allow 1
expect 0 "a listed import passes"
echo "export const f = () => import('../membership/a');" >> "$T/$LOW"
expect 1 "a second use of a listed import fails"

core_reset
allow 1
expect 1 "a listed import the code no longer has fails"
grep -qF "allows 1, the code has 0: delete the entry" <<<"$out" || fail "message says to delete the entry: $out"

core_reset
echo "export const x = 1;" > "$T/$LIB/problems.ts"
echo "import { x } from '@/lib/problems';" > "$T/$LOW"
expect 1 "a core area importing an app file fails"

core_reset
mkdir -p "$T/checkin-app/src/types"
echo "export type S = 1;" > "$T/checkin-app/src/types/auth.ts"
echo "import type { S } from '@/types/auth';" > "$T/$LOW"
expect 0 "a core area importing the session user type passes"
echo "import type { b } from '@/lib/household/b';" > "$T/checkin-app/src/types/next-auth.d.ts"
expect 1 "the session augmentation importing a later area fails"

core_reset
echo "import { b } from '@/lib/membership/a';" > "$T/$LIB/household/__tests__/b.test.ts"
echo "import { P } from '@/generated/prisma/client';" > "$T/$LOW"
expect 0 "a test file, and the ungenerated Prisma client, pass"
