#!/usr/bin/env bash
# Exits 0 when CI on a push to main has nothing left to do: the merge queue's CI
# run already passed on this exact commit. Exits 1 when CI must run in full,
# which includes any failure to find out.
#
# A push that changes package-lock.json always runs in full: PR runs can restore
# npm and Jest caches only from main, and both are keyed on that file.
#
#   merge-queue-passed.sh <sha before the push> <pushed sha>
set -uo pipefail
before=$1 sha=$2

passed=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?event=merge_group&status=success&head_sha=$sha" \
  --jq "[.workflow_runs[] | select(.head_sha == \"$sha\" and .conclusion == \"success\")] | length") || passed=0
if ! [ "${passed:-0}" -gt 0 ] 2>/dev/null; then
  echo "No passing merge-queue run found for $sha."
  exit 1
fi

if ! lockfile=$(git diff --name-only "$before" "$sha" -- package-lock.json) || [ -n "$lockfile" ]; then
  echo "package-lock.json changed (or the push range is unknown): main's caches need a full run."
  exit 1
fi
echo "The merge queue already passed $sha."
