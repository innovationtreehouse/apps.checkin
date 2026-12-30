#!/usr/bin/env bash
# Runnable check for run-ecs-task.sh: a stubbed aws, no network.
#
#   scripts/test-run-ecs-task.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
SCRIPT="$PWD/run-ecs-task.sh"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; cat "$T/out" >&2; exit 1; }

# Records every call in $STUB/calls. run-task and describe-tasks answer with
# $STUB/run and $STUB/describe, and fail when that file is missing. The wait
# succeeds on call number $WAIT_OK.
cat > "$T/aws" <<'STUB_EOF'
#!/usr/bin/env bash
echo "$*" >> "$STUB/calls"
case "$1 $2" in
  "ecs describe-services") echo '{"awsvpcConfiguration":"from-service"}' ;;
  "ecs run-task") cat "$STUB/run" 2>/dev/null || exit 254 ;;
  "ecs wait") [ "$(grep -c '^ecs wait' "$STUB/calls")" -ge "$WAIT_OK" ] || exit 255 ;;
  "ecs describe-tasks") cat "$STUB/describe" 2>/dev/null || exit 254 ;;
  "logs get-log-events") echo '{"events":[{"message":"task output line"},{"message":"DETAIL: Key (email)=(row-value) exists"}]}' ;;
  *) echo "unexpected aws call: $*" >&2; exit 99 ;;
esac
STUB_EOF
chmod +x "$T/aws"
echo '{"containerOverrides":[{"name":"app"}]}' > "$T/overrides.json"

CREATED='{"tasks":[{"taskArn":"arn:aws:ecs:r:1:task/c/abc"}],"failures":[]}'
stopped() {  # stopped <exitCode> <stoppedReason> [container reason]
  jq -n --argjson code "$1" --arg why "$2" --arg detail "${3:-}" '{tasks: [{lastStatus: "STOPPED", stoppedReason: $why,
    containers: [{name: "sidecar", exitCode: 0},
                 {name: "app"} + (if $code == null then {} else {exitCode: $code} end)
                               + (if $detail == "" then {} else {reason: $detail} end)]}]}'
}

run() {  # run <expected-exit> <expected-waits> <wait-ok-on> <run json> <describe json> [VAR=value...]
  local want=$1 waits=$2 ok=$3 created=$4 described=$5 got=0 n; shift 5
  rm -f "$T/calls" "$T/run" "$T/describe"
  [ -z "$created" ] || echo "$created" > "$T/run"
  [ -z "$described" ] || echo "$described" > "$T/describe"
  env PATH="$T:$PATH" STUB="$T" WAIT_OK="$ok" ECS_CLUSTER=c ECS_SERVICE=s "$@" \
    bash "$SCRIPT" arn:aws:ecs:r:1:task-definition/fam:7 "$T/overrides.json" Job > "$T/out" 2>&1 || got=$?
  [ "$got" = "$want" ] || fail "exit $got, want $want"
  n=$(grep -c '^ecs wait' "$T/calls")
  [ "$n" = "$waits" ] || fail "$n waits, want $waits"
  [ "$(grep -c '^ecs run-task' "$T/calls")" = 1 ] || fail "want exactly one run-task call"
  ! grep -q 'row-value' "$T/out" || fail "row data printed"
}
says() { grep -qF -- "$1" "$T/out" || fail "output lacks: $1"; }
never() { ! grep -qF -- "$1" "$T/out" || fail "output has: $1"; }
called() { grep -qF -- "$1" "$T/calls" || fail "no aws call with: $1"; }

DONE="Essential container in task exited"

run 0 1 1 "$CREATED" "$(stopped 0 "$DONE")"
says "task output line"; never "::error::"
called "--launch-type FARGATE"; called "from-service"
called "--log-group-name /ecs/fam --log-stream-name ecs/app/abc"

run 3 1 1 "$CREATED" "$(stopped 3 "$DONE")"
says "::error::Job failed (exit 3; stopped: $DONE)"; says "task output line"

run 137 1 1 "$CREATED" "$(stopped 137 "$DONE" "OutOfMemoryError: killed")"
says "$DONE; OutOfMemoryError: killed"

# A task that stops during the second or third wait.
run 0 2 2 "$CREATED" "$(stopped 0 "$DONE")"
run 0 3 3 "$CREATED" "$(stopped 0 "$DONE")"

# Not confirmed stopped, even when a container already reports exit 0.
run 124 3 99 "$CREATED" '{"tasks":[{"lastStatus":"RUNNING","containers":[{"name":"app"}]}]}'
says "It may still be running against the database"; says "task output line"
run 124 3 99 "$CREATED" '{"tasks":[{"lastStatus":"DEPROVISIONING","containers":[{"name":"app","exitCode":0}]}]}'
run 124 1 1 "$CREATED" ""
says "status: unknown"
run 124 1 1 "$CREATED" '{"tasks":[],"failures":[{"reason":"MISSING"}]}'
run 124 0 1 "" ""
says "unknown whether a task started"

# Never started.
run 125 1 1 "$CREATED" "$(stopped null "Task failed to start")"
says "without an exit code: Task failed to start"
run 125 0 1 '{"tasks":[],"failures":[{"reason":"RESOURCE:CPU"}]}' ""
says "task was not created: RESOURCE:CPU"
run 126 1 1 "$CREATED" "$(stopped null "CannotPullContainerError: denied")"
says "could not pull its image: CannotPullContainerError: denied"

# Pointer-only prints ECS's reason and never reads the task's output.
for code in 0 3 null; do
  want=$code; [ "$code" != null ] || want=125
  run "$want" 1 1 "$CREATED" "$(stopped "$code" "ecs reason")" LOG_POINTER_ONLY=1
  says "ecs reason"; never "task output line"
  ! grep -q '^logs' "$T/calls" || fail "pointer-only read the task's logs"
done
run 124 3 99 "$CREATED" '{"tasks":[{"lastStatus":"RUNNING"}]}' LOG_POINTER_ONLY=1
never "task output line"

run 0 1 1 "$CREATED" "$(stopped 0 "$DONE")" ECS_SPOT=1 NETWORK_CONFIG=given-network
called "capacityProvider=FARGATE_SPOT,weight=1"; called "--network-configuration given-network"
! grep -q 'launch-type\|describe-services' "$T/calls" || fail "ignored ECS_SPOT or NETWORK_CONFIG"

echo "run-ecs-task.sh: all checks passed"
