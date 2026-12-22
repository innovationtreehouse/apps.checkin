#!/usr/bin/env bash
# Runnable check for ci-push-image.sh — a stubbed docker, no network.
#
#   scripts/test-ci-push-image.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# The stub logs each call and fails the first $FAILS of them.
cat > "$T/docker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$LOG"
[ "$(wc -l < "$LOG")" -gt "$FAILS" ] || { echo "unknown blob" >&2; exit 1; }
STUB
chmod +x "$T/docker"

run() {  # run <failing calls> <expected exit> <expected calls, comma-separated> <image...>
  local fails=$1 want=$2 calls=$3; shift 3
  : > "$T/log"
  PATH="$T:$PATH" LOG="$T/log" FAILS="$fails" PUSH_RETRY_DELAYS="0 0" \
    bash ./ci-push-image.sh "$@" >/dev/null 2>&1
  local got=$?
  [ "$got" = "$want" ] || fail "$fails failures: exit $got, want $want"
  [ "$(paste -sd, "$T/log")" = "$calls" ] || fail "$fails failures: calls $(paste -sd, "$T/log"), want $calls"
}

run 0 0 "push a" a
run 2 0 "push a,push a,push a" a
run 3 1 "push a,push a,push a" a b
run 1 0 "push a,push a,push b" a b
echo "ci-push-image.sh: all checks passed"
