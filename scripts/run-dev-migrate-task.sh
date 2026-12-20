#!/usr/bin/env bash
# Run one task on dev's migrate task definition with the given overrides, wait for it,
# print its redacted log tail, and exit with the task's exit code.
#
#   scripts/run-dev-migrate-task.sh <overrides.json> <label>
#
# Reads ECS_CLUSTER, ECS_SERVICE and MIGRATE_TASK_FAMILY from the environment
# (.github/workflows/db-rebuild-dev.yml), whose preflight has checked the family is dev's.
set -euo pipefail

OVERRIDES="${1:?usage: run-dev-migrate-task.sh <overrides.json> <label>}"
LABEL="${2:?usage: run-dev-migrate-task.sh <overrides.json> <label>}"

NETWORK_CONFIG=$(aws ecs describe-services \
  --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --query 'services[0].networkConfiguration' --output json)

TASK_ARN=$(aws ecs run-task \
  --cluster "$ECS_CLUSTER" \
  --task-definition "$MIGRATE_TASK_FAMILY" \
  --launch-type FARGATE \
  --network-configuration "$NETWORK_CONFIG" \
  --overrides "file://$OVERRIDES" \
  --query 'tasks[0].taskArn' --output text)
echo "$LABEL task: $TASK_ARN"

# Each wait gives up after 10 minutes; a fresh migrate plus the reseed can take longer.
for _ in 1 2 3; do
  aws ecs wait tasks-stopped --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN" && break
done

EXIT_CODE=$(aws ecs describe-tasks \
  --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN" \
  --query 'tasks[0].containers[0].exitCode' --output text)
echo "$LABEL exit code: $EXIT_CODE"

TASK_ID="${TASK_ARN##*/}"
echo "--- $LABEL container logs (/ecs/$MIGRATE_TASK_FAMILY) ---"
"$(dirname "$0")/dump-task-logs.sh" "/ecs/$MIGRATE_TASK_FAMILY" "ecs/checkin-migrate/$TASK_ID"
echo "--- end $LABEL container logs ---"

if [ "$EXIT_CODE" != "0" ]; then
  echo "::error::$LABEL failed (exit $EXIT_CODE) — see container logs above"
  exit 1
fi
