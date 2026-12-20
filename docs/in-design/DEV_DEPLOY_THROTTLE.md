# Dev deploys on a cadence, and one CI run per merge

## Problem

Every pull request that merges to `main` is tested twice and then deployed to
dev on its own.

The merge queue runs the full test pipeline on the exact commit it is about to
land. Once that commit lands on `main`, the same pipeline runs again on the same
commit, and only that second run starts the dev deploy. A dev deploy takes about
15 minutes (the median of 203 green runs between 2026-11-30 and 2026-12-19; 10%
took under 12.6 minutes and 10% over 18.8).

Merges arrive in bursts: up to five PRs land together, and the next burst comes
about 12 minutes later. Each merge gets its own deploy, and two deploys can run
at the same time, in which case whichever finishes last wins. During a busy hour,
dev is almost always partway through a deploy, and the second test run doubles
the CI minutes each merge costs.

## Objective

- Each merged commit is tested once, in the merge queue. A commit that reaches
  `main` without going through the queue is still tested in full before it can
  reach dev.
- Dev deploys at most once per window (30 minutes, see Q1). The first merge
  after a quiet window deploys at once. Every later merge in that window goes
  out in the next deploy. No merge is ever left undeployed.
- A PR can ask to skip the wait, and anyone with write access can deploy `main`
  by hand.
- Each deploy's comment lists every PR it shipped.

## Executive summary

| Who | What changes | What stays |
|---|---|---|
| PR authors | A merge can take up to one window (plus the 15-minute deploy) to reach dev, instead of about 15 minutes. The `deploy-now` label, added before merge, deploys at once. The comment on the PR names the deploy that shipped it and the other PRs that went with it. | The deploy itself: building the image, migrating the database, rolling out the service, deploying s-read. |
| Anyone debugging dev | A broken deploy may hold several PRs; its comment lists all of them. Finding the PR at fault means reading that list, not looking at one commit. | Every deploy still runs to completion; none is cancelled partway. |
| CI cost | A merge that went through the queue costs one full CI run, not two. The second run becomes a check of about a minute that confirms the queue already passed this commit. | What PR checks and merge-queue checks run, and the required status checks. PR runs restore their npm and Jest caches from `main`, and only a full push run saves them there; section 1 keeps those caches fresh. |
| Deploy cost | Fewer deploys in busy periods. A small job now starts at every window boundary and stops in seconds when there is nothing new. | — |

Cost of the change: edits to three workflow files (CI, Deploy dev, and the
dev database rebuild). No app code, no infrastructure, no change to the
protection on `main`.

This answers D18 in the developer discussions doc ("CI runs the full pipeline
twice on every merge"). The owner combined D18 with this proposal on 2026-12-19.

## How it works today

1. A PR enters the merge queue. CI, flow tests and migration safety run on the
   queue's commit (`merge_group`).
2. When they pass, GitHub fast-forwards `main` to that same commit. The SHA
   stays the same: for PR #4418, merge-queue run and push run both tested
   `6bf8d9161`.
3. The push to `main` starts CI again, a second full run on that commit.
4. When that run passes, Deploy dev starts (`workflow_run` on CI, push events
   only) and deploys that commit.
5. Deploy dev's concurrency group is per commit, so every merge's deploy runs,
   and back-to-back merges deploy in parallel.

## Design

### 1. CI on push to main: skip what the queue already tested

CI keeps its `push` trigger on `main`. Its first job (`changes`) gets one more
case: on a push event, it looks up a successful `merge_group` CI run whose head
SHA equals the pushed SHA.

- **Found:** the queue already tested this exact commit. `changes` reports that
  nothing needs to run, and the required jobs report success without doing their
  work, the same path a docs-only PR already takes. The run finishes in about a
  minute.
- **Not found:** the commit reached `main` some other way. CI runs in full, as
  it does today.
- **Found, but the commit changes `package-lock.json`:** CI runs in full anyway.
  See "Caches" below.

This keeps the push run as the signal Deploy dev listens for, so Deploy dev needs
no new way to find out a commit passed. A push run is green only if the commit
passed the full pipeline once.

Why not drop the push trigger entirely: a commit that skipped the queue would
then never be tested, and Deploy dev would have no event to start from. The
protection on `main` makes such a push rare (required checks, applied to admins
too, no force pushes), but the skip check is what lets the design rely on that
rather than assume it.

**Caches.** PR runs restore their npm and Jest caches from `main`. A cache the
merge queue saves stays on the queue's temporary branch, so only a full push
run on `main` saves the caches PR runs read. On the skip path those steps do
not run.

Both caches are keyed on the lockfile. Between lockfile changes, a skipped push
run costs little. The npm cache is unchanged. The Jest cache key also carries
the commit, so PR runs fall back to the newest cache with the same lockfile. That
cache is somewhat older, but still warm. A merge that changes the lockfile would
leave PR runs with no cache to restore until the next full push run. So such a
merge always gets the full push run: lockfile changes are rare, and that run
saves fresh caches under the new key.

### 2. Deploy dev: one queue, deploy the newest green commit

**Triggers**

- `workflow_run` on CI completing for a push to `main` (as today).
- `schedule`, at each window boundary: `7,37 * * * *` for 30 minutes. Minute 0
  is avoided because GitHub delays scheduled runs at the top of the hour.
- `workflow_dispatch`: a "Run workflow" button that deploys now.

**Concurrency**

One group for all of them: `checkin-deploy-dev`, `cancel-in-progress: false`.
GitHub then keeps at most one running deploy and one waiting run, and a newer
run replaces the waiting one. A running deploy is never cancelled.

Because the waiting run can be replaced, a run never deploys the commit that
started it. It deploys the newest commit on `main` that has a green push CI run,
looked up when the run starts. A replaced run's commit is therefore included in
the run that replaced it.

**The gate**

A new first job decides whether to deploy, and stops in seconds when it
shouldn't. Its inputs:

- **Target:** the newest commit on `main` (first parent, from the head back)
  whose push CI run succeeded.
- **Live:** the commit dev is running now, and when that deploy started. Read
  from the ECS service: the image tag of its current task definition (images
  are tagged with the commit SHA), and the start time of its primary deployment.
  See Q2.

Rules, in order:

1. A dev database rebuild is running: stop. The first scheduled run after it
   finishes deploys `main` (rule 5).
2. Target equals live: stop. Nothing new.
3. The run came from `workflow_dispatch`: deploy.
4. Any PR between live and target carries the `deploy-now` label: deploy.
5. The run came from the schedule: deploy.
6. The run came from CI and the live deploy started a full window ago or more:
   deploy. This is the first merge after a quiet spell.
7. Otherwise stop. The next scheduled run will deploy it.

Worked example, a burst of 10 with a 30-minute window and dev quiet since 09:00:

| Time | Event | Gate | Result |
|---|---|---|---|
| 10:02 | PRs 1–5 land; push CI passes for each | Rule 6 for the first: last deploy started 62 minutes ago | Deploy starts, shipping PR 1 and any of 2–5 whose push CI has already passed |
| 10:03 | Runs for 2–5 | Each waits, then replaces the one before | One waiting run |
| 10:14 | PRs 6–10 land | Their runs replace the waiting one | One waiting run |
| 10:17 | First deploy finishes | Waiting run starts: target is PR 10, last deploy started 15 minutes ago, rule 7 | Stops |
| 10:37 | Scheduled run | Rule 5 | Deploys PR 10's commit, shipping everything not yet on dev |

PR 10 reached dev 23 minutes after it merged, and dev ran two deploys instead of
ten.

**The deploy itself**

Unchanged, except that it checks out and builds the target commit the gate
picked instead of `workflow_run.head_sha`. The gate passes that commit as a job
output. The s-read job also reads `workflow_run.head_sha` today, which is empty
on a scheduled or manual run, so it takes the same output.

**The comment on each PR**

The comment step lists the commits between live and target and finds the PR for
each (`commits/{sha}/pulls`, as today for one commit). It posts one comment on
each of those PRs. The comment names the deployed commit and lists every PR the
deploy shipped. A direct push in the range shows as its commit, with no PR.

### 3. The `deploy-now` label

A repository label, `deploy-now`. It has to be on the PR before the PR merges.
Adding it afterwards changes nothing; use "Run workflow" instead. A forced deploy
still waits for a deploy that is already running, up to about 15 minutes.

### 4. Other workflows

- The nightly browser e2e run reads `main` on its own schedule and is not
  affected.
- Staging and prod deploys run CI through `workflow_call` and are not affected.
- The dev database rebuild has its own concurrency group. Today its summary
  tells the operator to hold merges while it runs. Under this design that is no
  longer enough: a commit merged before the hold can deploy at the next
  scheduled run and migrate mid-rebuild. The gate's rule 1 stops any deploy
  while a rebuild runs. The rebuild's summary changes to say so, and drops
  "then re-run Deploy dev", because the next scheduled run deploys `main`. A
  deploy already running when the rebuild starts is not covered, as today.

## Open questions

**Q1. Window length.** 30 minutes is the proposal. With 15-minute deploys, a
window of 30 merges about two or three bursts into each deploy (example above).
A window of 20 merges fewer bursts and gets each PR to dev sooner. A window of
40 or 60 merges more and gets each PR there later.

**Q2. Where the gate reads "live" from.** Proposed: the ECS service, which is
what dev is actually running, including after a deploy done some other way. The
alternative is the last green Deploy dev run on GitHub. That needs no AWS
credentials in the gate job, but it is wrong whenever dev was deployed outside
this workflow.

Example: a deploy is rolled back by hand to commit `f7e5fab`. ECS reports
`f7e5fab`, and the next run redeploys `main`. The last green run still reports
`9afc595`, which equals the target, so the gate stops (rule 2) and dev stays on
the rolled-back commit until the next merge.

**Q3. A failed deploy.** Proposed: no special case. Live stays at the last good
commit, so the next scheduled run tries the newest green commit again, every
window, until it succeeds or someone fixes `main`. A deploy that keeps failing
retries every window rather than once per merge. Today it retries once per
merge.

## Tests

The change is workflow YAML; CI has no test harness for workflows. Checking it:

- The gate's decision is a shell script with its inputs passed in (target, live,
  live start time, event, labels). It gets a self-check script that runs the
  seven rules against the burst example above and against each Q2 and Q3 case,
  run in CI.
- After merge: watch the first burst on dev and compare the deploy comments
  against the merged PRs.
- A direct-push check needs a commit that reached `main` without the queue. If
  none occurs naturally, run CI's skip lookup by hand against a SHA that has no
  `merge_group` run, and confirm it reports a full run.
