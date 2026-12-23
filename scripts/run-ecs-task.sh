#!/usr/bin/env bash
# Run one ECS task with the given overrides, wait for it to stop, and print why it
# stopped and its redacted log tail.
#
#   scripts/run-ecs-task.sh <task-definition> <overrides.json> <label>
#
# Environment:
#   ECS_CLUSTER       cluster to run on
#   ECS_SERVICE       service whose network config the task copies
#   NETWORK_CONFIG    run-task network configuration, instead of ECS_SERVICE's
#   ECS_SPOT=1        run on FARGATE_SPOT instead of on-demand Fargate
#   LOG_POINTER_ONLY=1  print where the logs are, never the task's own output
#
# Exits with the container's exit code, or:
#   124  the task is not confirmed stopped, so it may still be running. Never retry this.
#   125  no exit code: ECS created no task, or stopped it before the container ran
#   126  the task's image could not be pulled
set -euo pipefail

USAGE="usage: run-ecs-task.sh <task-definition> <overrides.json> <label>"
TASK_DEFINITION="${1:?$USAGE}"
OVERRIDES="${2:?$USAGE}"
LABEL="${3:?$USAGE}"

# Each wait gives up after 10 minutes. A workflow step keeps the one-hour AWS
# credentials it started with, so callers renew them between long tasks.
MAX_WAITS=3

fail() {
  local code=$1; shift
  echo "::error::$LABEL $*"
  exit "$code"
}

CONTAINER=$(jq -er '.containerOverrides[0].name' "$OVERRIDES") || fail 1 "overrides name no container"
FAMILY="${TASK_DEFINITION##*/}"
FAMILY="${FAMILY%%:*}"

if [ -z "${NETWORK_CONFIG:-}" ]; then
  NETWORK_CONFIG=$(aws ecs describe-services \
    --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
    --query 'services[0].networkConfiguration' --output json) \
    || fail 1 "could not read the network config of service $ECS_SERVICE; no task was started"
fi

if [ "${ECS_SPOT:-}" = 1 ]; then
  CAPACITY=(--capacity-provider-strategy "capacityProvider=FARGATE_SPOT,weight=1")
else
  CAPACITY=(--launch-type FARGATE)
fi

RUN=$(aws ecs run-task \
  --cluster "$ECS_CLUSTER" \
  --task-definition "$TASK_DEFINITION" \
  "${CAPACITY[@]}" \
  --network-configuration "$NETWORK_CONFIG" \
  --overrides "file://$OVERRIDES" \
  --output json) \
  || fail 124 "run-task call failed, so it is unknown whether a task started. Check cluster $ECS_CLUSTER before re-running."

TASK_ARN=$(jq -r '.tasks[0].taskArn // empty' <<<"$RUN")
if [ -z "$TASK_ARN" ]; then
  fail 125 "task was not created: $(jq -r '[.failures[]? | [.reason, .detail] | map(select(.)) | join(" ")] | join("; ")' <<<"$RUN")"
fi
echo "$LABEL task: $TASK_ARN"

for ((i = 1; i <= MAX_WAITS; i++)); do
  if aws ecs wait tasks-stopped --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN"; then break; fi
  echo "$LABEL task not stopped after wait $i of $MAX_WAITS"
done

TASK=$(aws ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN" --output json) || TASK='{}'
STATUS=$(jq -r '.tasks[0].lastStatus // "unknown"' <<<"$TASK")
EXIT_CODE=$(jq -r --arg name "$CONTAINER" \
  'first(.tasks[0].containers[]? | select(.name == $name) | .exitCode) // "none"' <<<"$TASK")
# ECS's own text: the task's stoppedReason, then the container's (where an out-of-memory kill is named).
REASON=$(jq -r --arg name "$CONTAINER" \
  '[.tasks[0].stoppedReason, first(.tasks[0].containers[]? | select(.name == $name) | .reason)]
   | map(select(.)) | join("; ") | if . == "" then "none given" else . end' <<<"$TASK")
echo "$LABEL status: $STATUS, exit code: $EXIT_CODE (stopped: $REASON)"

LOG_ARGS=("/ecs/$FAMILY" "ecs/$CONTAINER/${TASK_ARN##*/}")
if [ "${LOG_POINTER_ONLY:-}" = 1 ]; then LOG_ARGS=(--pointer-only "${LOG_ARGS[@]}"); fi
echo "--- $LABEL container logs (/ecs/$FAMILY) ---"
"$(dirname "$0")/dump-task-logs.sh" "${LOG_ARGS[@]}"
echo "--- end $LABEL container logs ---"

if [ "$STATUS" != STOPPED ]; then
  fail 124 "task is not confirmed stopped (status: $STATUS). It may still be running against the database, and nothing has stopped it. Check $TASK_ARN before re-running."
fi
if [[ "$REASON" == *CannotPullContainerError* ]]; then
  fail 126 "task could not pull its image: $REASON"
fi
if [ "$EXIT_CODE" = none ]; then
  fail 125 "task stopped without an exit code: $REASON"
fi
if [ "$EXIT_CODE" != 0 ]; then
  fail "$EXIT_CODE" "failed (exit $EXIT_CODE; stopped: $REASON). See the container logs above."
fi
