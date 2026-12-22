#!/usr/bin/env bash
# Decides whether a Deploy dev run deploys, and which commit it ships. The rules
# are in docs/ops/dev-instance.md, "Deploys".
#
# Needs a full clone with a current origin/main, gh, aws, jq and python3, and:
#   EVENT           workflow_run | schedule | workflow_dispatch
#   CI_SHA          on workflow_run, the commit whose CI run just passed
#   WINDOW_MINUTES  the least time between deploys that nobody asked for
#   MAX_FAILURES    how many failed deploys of one commit end its retries
#   ECS_CLUSTER, ECS_SERVICE, GITHUB_REPOSITORY, GITHUB_OUTPUT
#
# Writes deploy=true|false. With true, also: target (the commit to ship), prs
# (PR numbers it ships) and commits (short SHAs it ships that have no PR).
set -euo pipefail

API="repos/$GITHUB_REPOSITORY"

stop() {
  echo "Not deploying: $1"
  echo "deploy=false" >> "$GITHUB_OUTPUT"
  exit 0
}

# ECS shows a new image as live even when its rollout failed, so only a commit
# that Deploy dev marked with this status counts as deployed.
deployed_ok() {
  local n
  n=$(gh api "$API/commits/$1/status" \
    --jq '[.statuses[] | select(.context == "dev-deploy" and .state == "success")] | length') || exit 1
  [ "$n" != 0 ]
}

rebuilds=$(gh api "$API/actions/workflows/db-rebuild-dev.yml/runs?per_page=20" \
  --jq '[.workflow_runs[] | select(.status != "completed")] | length')
[ "$rebuilds" = 0 ] || stop "a dev database rebuild is running."

# Target: the newest commit on main whose push CI run passed. The run list can
# lag behind the event that started this run, so CI_SHA is added to it.
green=$(gh api "$API/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=100" \
  --jq '.workflow_runs[].head_sha')
green="$green"$'\n'"${CI_SHA:-}"
target=""
while read -r sha; do
  if grep -qxF "$sha" <<<"$green"; then target=$sha; break; fi
done < <(git rev-list --first-parent -n 200 origin/main)
[ -n "$target" ] || stop "no recent commit on main has passed CI."

# Live: the commit in the service's image tag, and when that rollout started.
service=$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --query 'services[0]' --output json)
image=$(aws ecs describe-task-definition --task-definition "$(jq -r .taskDefinition <<<"$service")" \
  --query 'taskDefinition.containerDefinitions[0].image' --output text)
live=${image##*:}
git merge-base --is-ancestor "$live" origin/main 2>/dev/null || live=""
age=$(jq -r '[.deployments[] | select(.status == "PRIMARY") | .createdAt][0] // "1970-01-01T00:00:00+00:00"' <<<"$service" \
  | python3 -c 'import sys, time, datetime as d; print(int(time.time() - d.datetime.fromisoformat(sys.stdin.read().strip()).timestamp()) // 60)')
echo "Target ${target:0:7}; live ${live:0:7} (image $image), rolled out $age minutes ago."

if [ -n "$live" ] && git merge-base --is-ancestor "$target" "$live"; then
  [ "$target" = "$live" ] || stop "dev already runs a newer commit."
  if deployed_ok "$live"; then stop "dev already runs this commit."; fi
  echo "The last deploy of ${live:0:7} did not finish."
fi

# Everything since the last deploy that finished ships in this one.
start=${live:-$target^}
base=""
while read -r sha; do
  if deployed_ok "$sha"; then base=$sha; break; fi
done < <(git rev-list --first-parent -n 50 "$start")
base=${base:-$start}
[ "$(git rev-parse "$base")" != "$target" ] || base="$target^"

prs="" commits="" forced=""
while read -r sha; do
  pr=$(gh api "$API/commits/$sha/pulls" --jq '
    [.[] | select(.merged_at != null and .base.ref == "main")][0] // empty
    | "\(.number) \(any(.labels[]; .name == "deploy-now"))"')
  if [ -z "$pr" ]; then commits="$commits ${sha:0:7}"; continue; fi
  case "$prs " in *" ${pr% *} "*) ;; *) prs="$prs ${pr% *}" ;; esac
  [ "${pr#* }" = false ] || forced="$forced #${pr% *}"
done < <(git rev-list --first-parent -n 100 "$base..$target")

# A commit that keeps failing is left alone until something changes. This comes
# before deploy-now, whose label stays on the PR and would force every retry.
failures=$(gh api "$API/commits/$target/statuses?per_page=100" \
  --jq '[.[] | select(.context == "dev-deploy" and .state == "failure")] | length')
if [ "$EVENT" != workflow_dispatch ] && [ "$failures" -ge "$MAX_FAILURES" ]; then
  stop "${target:0:7} failed to deploy $failures times; waiting for a new merge or a manual run."
fi

if [ "$EVENT" = workflow_dispatch ]; then why="started by hand"
elif [ -n "$forced" ]; then why="deploy-now on$forced"
elif [ "$EVENT" = schedule ]; then why="scheduled run"
elif [ "$age" -ge "$WINDOW_MINUTES" ]; then why="no deploy in the last $WINDOW_MINUTES minutes"
else stop "the last deploy was $age minutes ago; the next scheduled run ships ${target:0:7}."
fi

echo "Deploying ${target:0:7}: $why. PRs:${prs:- none}. Commits with no PR:${commits:- none}."
{
  echo "deploy=true"
  echo "target=$target"
  echo "prs=${prs# }"
  echo "commits=${commits# }"
} >> "$GITHUB_OUTPUT"
