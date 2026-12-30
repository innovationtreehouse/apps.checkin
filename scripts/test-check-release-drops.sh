#!/usr/bin/env bash
# Runnable check for check-release-drops.mjs — real git, no network.
#
#   scripts/test-check-release-drops.sh
#
# Builds a throwaway repo with a migration chain released as v1.2.0, then adds one
# migration per case on top and asserts the check fails or passes.
set -uo pipefail
cd "$(dirname "$0")"
CHECK="$PWD/check-release-drops.mjs"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
q() { git "$@" >/dev/null 2>&1; }

cd "$T"
q init -b main
q config user.email t@example.com; q config user.name t

CHAIN=checkin-app/prisma/migrations
mkdir -p "$CHAIN/20260101000000_base" packages/lib/prisma/migrations/20260101000000_base
cat > "$CHAIN/20260101000000_base/migration.sql" <<'SQL'
BEGIN;
CREATE TABLE "T" (
    "id" SERIAL NOT NULL,
    "a" TEXT NOT NULL,
    "s" "Status" NOT NULL DEFAULT 'X',
    "n" DECIMAL(10,2),
    CONSTRAINT "T_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "U" ("id" INTEGER NOT NULL);
CREATE INDEX "T_a_idx" ON "T"("a");
COMMIT;
SQL
cat > packages/lib/prisma/migrations/20260101000000_base/migration.sql <<'SQL'
CREATE TABLE "lib_rows" ("id" INTEGER NOT NULL, "note" TEXT);
SQL
q add -A; q commit -m base; q tag v1.2.0

# add_case <chain> <sql>: a fresh commit on v1.2.0 adding one migration.
add_case() {
  q checkout -q --detach v1.2.0
  mkdir -p "$1/20260201000000_case"
  printf '%s\n' "$2" > "$1/20260201000000_case/migration.sql"
  q add -A; q commit -m case
}

# expect <pass|fail> <name> <chain> <sql>: checked as a PR into rel/1.2, whose last release is v1.2.0.
expect() {
  add_case "$3" "$4"
  out=$(node "$CHECK" --line rel/1.2 2>&1); rc=$?
  if [ "$1" = pass ]; then
    [ $rc -eq 0 ] || { echo "$out"; fail "$2: should pass"; }
  else
    [ $rc -eq 1 ] || { echo "$out"; fail "$2: should fail"; }
    grep -q '::error file=' <<<"$out" || { echo "$out"; fail "$2: no ::error annotation"; }
  fi
  echo "   ✓ $1: $2"
}

echo "Drops fail a patch release"
expect fail "DROP TABLE" $CHAIN 'BEGIN; DROP TABLE "U"; COMMIT;'
expect fail "DROP TABLE IF EXISTS ... CASCADE" $CHAIN 'DROP TABLE IF EXISTS "U" CASCADE;'
expect fail "Prisma's multi-line DROP COLUMN" $CHAIN 'ALTER TABLE "T" DROP COLUMN "a",
DROP COLUMN "n";'
expect fail "DROP COLUMN IF EXISTS" $CHAIN 'ALTER TABLE "T" DROP COLUMN IF EXISTS "a";'
expect fail "DROP without COLUMN" $CHAIN 'ALTER TABLE "T" DROP "a";'
expect fail "Prisma's rename: drop old name, add new" $CHAIN 'ALTER TABLE "T" DROP COLUMN "a",
ADD COLUMN "b" TEXT NOT NULL;'
expect fail "re-add under a different type" $CHAIN 'ALTER TABLE "T" DROP COLUMN "n";
ALTER TABLE "T" ADD COLUMN "n" DOUBLE PRECISION;'
expect fail "drop alone" $CHAIN 'ALTER TABLE "T" DROP COLUMN "a";'
expect fail "re-add of a column with no known type" $CHAIN 'ALTER TABLE "T" DROP COLUMN "ghost";
ALTER TABLE "T" ADD COLUMN "ghost" TEXT;'
expect fail "DROP COLUMN inside a DO block" $CHAIN 'DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE column_name = '"'"'a'"'"') THEN
    ALTER TABLE "T" DROP COLUMN "a";
  END IF;
END $$;'
expect fail "DROP TABLE as the first statement of a DO body" $CHAIN 'DO $$ BEGIN DROP TABLE "U"; END $$;'
expect fail "DROP TABLE in an EXECUTE string" $CHAIN 'DO $$ BEGIN EXECUTE '"'"'DROP TABLE "U"'"'"'; END $$;'
expect fail "drop in a library chain" packages/lib/prisma/migrations 'ALTER TABLE "lib_rows" DROP COLUMN "note";'

echo "Not drops: pass"
expect pass "same-migration re-add, same name and type (generated column)" $CHAIN 'BEGIN;
ALTER TABLE "T" DROP COLUMN "s";
ALTER TABLE "T" ADD COLUMN "s" "Status" GENERATED ALWAYS AS (
CASE WHEN "a" IS NULL THEN '"'"'X'"'"'::"Status" ELSE '"'"'Y'"'"'::"Status" END
) STORED NOT NULL;
COMMIT;'
expect pass "same-migration re-add, type spelled with other spacing" $CHAIN 'ALTER TABLE "T" DROP COLUMN "n", ADD COLUMN "n" DECIMAL( 10, 2 );'
expect pass "RENAME COLUMN and RENAME TO" $CHAIN 'ALTER TABLE "T" RENAME COLUMN "a" TO "b";
ALTER TABLE "U" RENAME TO "V";'
expect pass "DROP CONSTRAINT, DROP DEFAULT, DROP NOT NULL, DROP INDEX" $CHAIN 'ALTER TABLE "T" DROP CONSTRAINT "T_pkey";
ALTER TABLE "T" ALTER COLUMN "s" DROP DEFAULT, ALTER COLUMN "a" DROP NOT NULL;
DROP INDEX "T_a_idx";'
expect pass "DROP only in comments" $CHAIN '-- DROP TABLE "U";
/* ALTER TABLE "T" DROP COLUMN "a"; */
ALTER TABLE "T" ADD COLUMN "c" INTEGER;'

echo "Release modes, on a commit that drops a column"
add_case $CHAIN 'ALTER TABLE "T" DROP COLUMN "a";'
q tag v1.2.1
out=$(node "$CHECK" --release v1.2.1 2>&1); rc=$?
[ $rc -eq 1 ] || { echo "$out"; fail "--release v1.2.1 should fail"; }
echo "   ✓ fail: --release v1.2.1 (patch)"
q tag v1.3.0
out=$(node "$CHECK" --release v1.3.0 2>&1); rc=$?
[ $rc -eq 0 ] || { echo "$out"; fail "--release v1.3.0 should pass"; }
echo "   ✓ pass: --release v1.3.0"
q tag -d v1.3.0
out=$(node "$CHECK" --line rel/1.3 2>&1); rc=$?
[ $rc -eq 0 ] || { echo "$out"; fail "--line rel/1.3 with no v1.3 tag should pass"; }
echo "   ✓ pass: --line rel/1.3 before its first release"
out=$(node "$CHECK" --warn v1.2.0 2>&1); rc=$?
[ $rc -eq 0 ] && grep -q '::warning file=.*Holds a drop' <<<"$out" || { echo "$out"; fail "--warn should warn and exit 0"; }
echo "   ✓ warn: --warn annotates and exits 0"
q tag v1.2.2 v1.2.1 && q tag -d v1.2.1
out=$(node "$CHECK" --release v1.2.2 2>&1); rc=$?
[ $rc -eq 1 ] || { echo "$out"; fail "--release v1.2.2 should fail against v1.2.0"; }
echo "   ✓ fail: --release v1.2.2 compares against the last release, v1.2.0"

echo "All check-release-drops cases pass."
