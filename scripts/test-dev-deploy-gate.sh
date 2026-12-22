#!/usr/bin/env bash
# Runnable check for dev-deploy-gate.sh and merge-queue-passed.sh: stubbed gh and
# aws, a throwaway git repo, no network.
#
#   scripts/test-dev-deploy-gate.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
GATE="$PWD/dev-deploy-gate.sh" QUEUE="$PWD/merge-queue-passed.sh"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; cat "$T/log" >&2; exit 1; }

mkdir "$T/bin" "$T/repo"
# Each API answer is a file in $STUB; a missing file fails the call.
cat > "$T/bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$2" in
  */db-rebuild-dev.yml/runs*) f=rebuilds ;;
  */ci.yml/runs*event=push*) f=green ;;
  */ci.yml/runs*event=merge_group*) f=queue ;;
  */commits/*/status) f=status-$(basename "$(dirname "$2")"); [ -f "$STUB/$f" ] || f=no-status ;;
  */commits/*/statuses*) f=history-$(basename "$(dirname "$2")"); [ -f "$STUB/$f" ] || f=no-history ;;
  */commits/*/pulls) f=pulls-$(basename "$(dirname "$2")") ;;
  *) echo "unexpected gh call: $*" >&2; exit 99 ;;
esac
[ "$3" = --jq ] || exit 99
jq -r "$4" "$STUB/$f"
EOF
cat > "$T/bin/aws" <<'EOF'
#!/usr/bin/env bash
case "$2" in
  describe-services) cat "$STUB/service" ;;
  describe-task-definition) cat "$STUB/image" ;;
  *) echo "unexpected aws call: $*" >&2; exit 99 ;;
esac
EOF
chmod +x "$T/bin/gh" "$T/bin/aws"
export PATH="$T/bin:$PATH" STUB="$T" GITHUB_REPOSITORY=o/r GITHUB_OUTPUT="$T/out"
export ECS_CLUSTER=c ECS_SERVICE=s WINDOW_MINUTES=30 MAX_FAILURES=3

# Ten commits on main: C1..C10, where commit N is PR N.
cd "$T/repo" || exit 1
git init -q .
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
C=(none)
for n in 1 2 3 4 5 6 7 8 9 10; do
  echo "$n" > file
  [ "$n" != 5 ] || echo "$n" > package-lock.json
  git add . && git commit -qm "$n"
  C[n]=$(git rev-parse HEAD)
done
git update-ref refs/remotes/origin/main HEAD
OFF_MAIN=$(git commit-tree -m off "HEAD^{tree}" -p "${C[3]}")

pull() {  # pull <n> [label]
  jq -n --argjson n "$1" --arg l "${2:-other}" \
    '[{number: $n, merged_at: "x", base: {ref: "main"}, labels: [{name: $l}]}]' > "$T/pulls-${C[$1]}"
}
failed() {  # failed <n> <times>: commit n's status history, with another check's failure in it
  jq -n --argjson times "$2" '[range($times) | {context: "dev-deploy", state: "failure"}]
    + [{context: "other", state: "failure"}, {context: "dev-deploy", state: "success"}]' > "$T/history-${C[$1]}"
}
finished() { echo '{"statuses":[{"context":"dev-deploy","state":"success"}]}' > "$T/status-$1"; }
green() {  # green <n>...
  local n; for n in "$@"; do echo "${C[n]}"; done | jq -R '{head_sha: .}' | jq -s '{workflow_runs: .}' > "$T/green"
}
live() {  # live <sha> <minutes ago>
  echo "ghcr.io/o/r-dev:$1" > "$T/image"
  python3 -c 'import sys, json, datetime as d
at = d.datetime.now(d.timezone.utc) - d.timedelta(minutes=int(sys.argv[1]))
old = at - d.timedelta(days=9)
print(json.dumps({"taskDefinition": "td", "deployments": [
  {"status": "ACTIVE", "createdAt": old.isoformat()}, {"status": "PRIMARY", "createdAt": at.isoformat()}]}))' "$2" > "$T/service"
}
reset() {  # dev runs C2, which finished deploying 62 minutes ago; all of main is green
  rm -f "$T"/status-* "$T"/pulls-* "$T"/history-*
  echo '[]' > "$T/no-history"
  echo '{"statuses":[]}' > "$T/no-status"
  echo '{"workflow_runs":[{"status":"completed"}]}' > "$T/rebuilds"
  local n; for n in 1 2 3 4 5 6 7 8 9 10; do pull "$n"; done
  green 1 2 3 4 5 6 7 8 9 10
  finished "${C[2]}"; live "${C[2]}" 62
}
gate() {  # gate <event> [CI_SHA]
  : > "$T/out"
  EVENT=$1 CI_SHA="${2:-}" bash "$GATE" > "$T/log" 2>&1 || fail "gate exited $?"
}
ships() {  # ships <n> <prs> [commits]
  local want; want=$(printf 'deploy=true\ntarget=%s\nprs=%s\ncommits=%s' "${C[$1]}" "$2" "${3:-}")
  [ "$(cat "$T/out")" = "$want" ] || fail "want: $want; got: $(cat "$T/out")"
}
stops() { [ "$(cat "$T/out")" = "deploy=false" ] || fail "should stop"; grep -qF -- "$1" "$T/log" || fail "log lacks: $1"; }

# First merge after a quiet spell deploys at once.
reset; green 1 2 3; gate workflow_run "${C[3]}"; ships 3 "3"
# The run list lags: the commit that started the run still counts as green.
reset; green 1 2; gate workflow_run "${C[3]}"; ships 3 "3"
# Later in the window: wait, then the scheduled run ships everything.
reset; finished "${C[5]}"; live "${C[5]}" 15
gate workflow_run "${C[10]}"; stops "15 minutes ago"
gate schedule; ships 10 "10 9 8 7 6"
gate workflow_dispatch; ships 10 "10 9 8 7 6"
# The label counts on any PR waiting to ship, not only the newest.
pull 7 deploy-now; gate workflow_run "${C[10]}"; ships 10 "10 9 8 7 6"
# ...and not on one that already shipped.
pull 7; pull 5 deploy-now; gate workflow_run "${C[10]}"; stops "15 minutes ago"
# The window's edge.
live "${C[5]}" 30; gate workflow_run "${C[10]}"; ships 10 "10 9 8 7 6"

# Commits whose CI has not passed are passed over.
reset; green 1 2 3 4; gate schedule; ships 4 "4 3"
# A commit with no PR is listed by SHA.
reset; green 1 2 3 4; echo '[]' > "$T/pulls-${C[3]}"; gate schedule; ships 4 "4" "${C[3]:0:7}"

# Two commits from one PR list it once.
reset; green 1 2 3 4; cp "$T/pulls-${C[4]}" "$T/pulls-${C[3]}"; gate schedule; ships 4 "4"

# Nothing new, whoever asks.
reset; finished "${C[10]}"; live "${C[10]}" 62
gate schedule; stops "already runs this commit"
gate workflow_dispatch; stops "already runs this commit"
# Never step backwards when the live commit's CI is no longer green.
green 1 2 3; gate schedule; stops "newer commit"

# A rebuild holds off every deploy, a manual one included.
for s in queued in_progress; do
  reset; echo "{\"workflow_runs\":[{\"status\":\"completed\"},{\"status\":\"$s\"}]}" > "$T/rebuilds"
  gate workflow_dispatch; stops "rebuild is running"
done

# A rollout that failed is live in ECS but not marked finished: try it again, and
# report on every PR since the last deploy that finished.
reset; green 1 2 3 4; live "${C[4]}" 20
gate schedule; ships 4 "4 3"
gate workflow_run "${C[4]}"; stops "20 minutes ago"
# Retries stop at the third failure of one commit, deploy-now or not.
reset; green 1 2 3 4; failed 4 2; gate schedule; ships 4 "4 3"
failed 4 3; gate schedule; stops "failed to deploy 3 times"
pull 4 deploy-now
gate schedule; stops "failed to deploy 3 times"
gate workflow_run "${C[4]}"; stops "failed to deploy 3 times"
# A manual run and a new commit still deploy.
gate workflow_dispatch; ships 4 "4 3"
green 1 2 3 4 5; gate schedule; ships 5 "5 4 3"
# Rolled back by hand: main ships again.
reset; finished "${C[4]}"; green 1 2 3 4; gate schedule; ships 4 "4 3"
# No commit is marked yet: go by ECS alone.
reset; rm "$T"/status-*; green 1 2 3 4; gate schedule; ships 4 "4 3"
live "${C[4]}" 62; gate schedule; ships 4 "4"
# An image that is not a commit on main says nothing about what is live.
for tag in bootstrap "$OFF_MAIN"; do
  reset; live "$tag" 5; green 1 2 3 4; gate schedule; ships 4 "4 3"
done
# Nothing green.
reset; green; gate schedule; stops "passed CI"
# A failed lookup fails the run; it never deploys on a guess.
for f in rebuilds green service image "status-${C[2]}" "pulls-${C[4]}" no-history; do
  reset; rm "$T/$f" "$T/no-status"; : > "$T/out"
  if EVENT=schedule CI_SHA="" bash "$GATE" > "$T/log" 2>&1; then fail "$f missing: gate should fail"; fi
  ! grep -q deploy=true "$T/out" || fail "$f missing: gate said deploy"
done

queue() {  # queue <expected exit> <before> <sha> <log text>
  local got=0
  bash "$QUEUE" "$2" "$3" > "$T/log" 2>&1 || got=$?
  [ "$got" = "$1" ] || fail "merge-queue-passed exit $got, want $1"
  grep -qF -- "$4" "$T/log" || fail "log lacks: $4"
}
queued() { echo "{\"workflow_runs\":[{\"head_sha\":\"$1\",\"conclusion\":\"$2\"}]}" > "$T/queue"; }

queued "${C[8]}" success; queue 0 "${C[7]}" "${C[8]}" "already passed"
queued "${C[8]}" failure; queue 1 "${C[7]}" "${C[8]}" "No passing"
queued "${C[7]}" success; queue 1 "${C[7]}" "${C[8]}" "No passing"
echo '{"workflow_runs":[]}' > "$T/queue"; queue 1 "${C[7]}" "${C[8]}" "No passing"
rm "$T/queue"; queue 1 "${C[7]}" "${C[8]}" "No passing"
queued "${C[6]}" success
queue 1 "${C[4]}" "${C[6]}" "package-lock.json"
queue 1 0000000000000000000000000000000000000000 "${C[6]}" "package-lock.json"

echo "dev-deploy-gate and merge-queue-passed: all cases pass"
