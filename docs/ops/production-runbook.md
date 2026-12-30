# Production runbook

A production release is a published GitHub release on a `rel/<major>.<minor>`
branch, approved by one reviewer. [`deploy-prod.yml`](../../.github/workflows/deploy-prod.yml)
does the rest: it migrates, rolls out and smoke-tests the production app.
To back out a bad release, point the service at the previous task definition and
leave the database alone (see [Roll back](#roll-back)).

Why migrations run before the rollout, and what that demands of a schema change,
is in [Deploy / Migration Order of Operations](DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md).
Read it before releasing anything that carries a migration.

## Deploy

### 1. Update the release line

Each `major.minor` is one branch, and every patch on it ships from that branch.

- **Next release on an existing line:** open a PR from a `release/sync-*` branch
  into `rel/<major>.<minor>` that makes its tree match `main`. The branch requires
  a code owner's approval, so a direct push does not work. The PR body lists any
  commit that exists only on the release line and confirms `main` has it, because
  the sync would otherwise drop it.
- **Hotfix:** open a PR with only the fix into the release line, and make sure the
  same fix is on `main`.
- **New line:** `git push origin main:refs/heads/rel/<major>.<minor>`.

A migration that drops a table or column (`DROP TABLE`, `DROP COLUMN`,
including the drop that retires the old name in a rename) ships only in a `vX.Y.0` release, never in a patch
release ([rule 3](DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md#3-contract-last--in-a-separate-later-release)).
Its PR merges when that `.0` release is being cut. A patch release never carries
one: if `main` holds a drop, don't sync `main` into an existing line; ship a
hotfix, or cut the next `.0`. A column that the same migration adds back under
the same name and type is not a drop. Before a patch release, run this; every
line it prints must be such a column:

```bash
git diff v<previous> origin/rel/<major>.<minor> -- '*/migrations/*.sql' | grep -iE '^\+.*DROP +(TABLE|COLUMN)'
```

CI runs the same check, [`scripts/check-release-drops.mjs`](../../scripts/check-release-drops.mjs):
`migration-safety.yml` → "No drop in a patch release" fails a PR into a
`rel/<major>.<minor>` that has a release, and warns on a PR to `main` that adds
a drop; `deploy-prod.yml` fails a published patch release that carries one,
before revalidation and approval.

### 2. Check it on staging

Any push to `rel/**` runs [`deploy-staging.yml`](../../.github/workflows/deploy-staging.yml),
after approval on the `staging` environment. It rebuilds a scrubbed copy of
production's data, applies the release's migrations to it, and deploys to
the staging app. A migration that fails on real data shape fails
here first, so wait for this run before cutting the release.

To redeploy a line with no new commit, run the workflow by hand from that branch.
Set `reseed` off to keep staging's current data.

If a migration wedges staging with `P3009`, rerun by hand with
`resolve_rolled_back` set to the migration's name. That input exists only on
staging.

### 3. Cut the release

```bash
gh release create v<major>.<minor>.<patch> --target rel/<major>.<minor> --generate-notes
```

Publishing starts the deploy. A draft does not, and a pre-release does, so don't
mark a release as a pre-release unless it should ship.

### 4. Approve and watch

The run takes these steps in order, and each one stops the run if it fails.

| Step | What it does | What failure leaves running |
|---|---|---|
| Release branch match | The tag's commit must be on the branch its version names | Previous release |
| Revalidate | Runs all of CI against the tag | Previous release |
| Approval | One reviewer on the `production` environment | Previous release |
| Migrate | One-off ECS task: library databases first, then checkin's | Previous release, on a schema that may be partly migrated |
| Roll out | Registers a new task definition and waits for the service to stabilise | Depends how far ECS got; check the service |
| Smoke test | Expects a 200 or redirect from the live URL within about two minutes | New release |
| s-read, then the QuickBooks token refresher | Each deploys from the same tag | New app release |

The run's summary reports the result. Migrate task logs are printed in the run.

## When a deploy fails

- **Branch match or revalidate:** nothing has changed. Fix the release line and cut
  a new patch release.
- **Migrate:** the old release is still serving. A failed migration blocks every
  later deploy with `P3009` until someone resolves it; follow
  [rule 6](DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md#6-a-failed-migration-wedges-every-future-deploy-until-a-human-intervenes).
  Production has no workflow input for this, so it takes a one-off ECS task. Then
  re-run the failed run, which reuses the same tag.
- **Roll out or smoke test:** decide whether the new release is the cause. If it
  is, roll back. A cold database or a slow first boot can also exhaust the smoke
  test, so check the live URL before acting.
- **s-read or the refresher:** the app is already live on the new release. Fix the
  cause and re-run the failed run; its migrate and rollout steps run again against
  the same tag and apply nothing new.

## Roll back

Rolling back restores the previous image and nothing else. Migrations stay
applied, because the [order of operations](DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md#the-deploy-sequence)
already requires old code to run against the migrated schema during every
rollout. A migration that turns out to be wrong gets a new migration that
corrects it, never a by-hand reversal.

No workflow does this and it has not been rehearsed. It needs AWS credentials that
can update the service.

1. Find the revision running the previous release. The workflow tags each image
   with its commit, so compare the image against that tag's commit:

   ```bash
   git rev-parse 'v<previous>^{commit}'
   ```

   ```bash
   aws ecs list-task-definitions --family-prefix checkin-prod --sort DESC --max-items 5
   ```

   ```bash
   aws ecs describe-task-definition --task-definition checkin-prod:<revision> --query 'taskDefinition.containerDefinitions[0].image' --output text
   ```

2. Point the service at it and wait:

   ```bash
   aws ecs update-service --cluster treehouse-prod --service checkin-prod --task-definition checkin-prod:<revision>
   ```

   ```bash
   aws ecs wait services-stable --cluster treehouse-prod --services checkin-prod
   ```

3. Check the live URL, then fix the problem on the release line and cut a new patch
   release. The next deploy replaces the image in the latest task definition, so a
   rollback needs no cleanup.

Going back more than one release needs a check first. A destructive migration
ships only once the release before it has stopped using the old shape, so the
release two back may read a column that no longer exists. Compare the migrations
in between against that release's code before going further.

This covers the app only; s-read and the token refresher stay on the new release.
If one of them is at fault, fix it and release forward.

## Alerts

Alerts come from the Problems list on System Status → Health and its daily
email. Every scheduled job ends its run in one shared step
(`checkin-app/src/lib/finishRun.ts`), which records the run with its error and
its failures by kind. A run counts as failing when it has an error or any failure
other than `data`; `data` failures wait in finance's queue.

The finance alert address, the sysadmin list and the Board address come from app
settings (Settings → Email). Each is a group address, and alerts ignore personal
email opt-outs.

**Acting on one.** For a stuck item, open its page, fix the cause, then press
Retry. For a QuickBooks connection, that is
[step 3 of the go-live runbook](quickbooks-go-live.md) with the infra operator,
then reseeding the secret. For a failing or late job, read its last run under
Scheduled Jobs and the job logs.

### The Problems list

System Status → Health has a Problems list. It shows:

- every item stuck in the receipt flow (receipts, receiving, expenses, gifts,
  local inventory), oldest first, with its step and when it first failed;
- jobs that have not run on time;
- jobs whose latest run reported failures;
- a library whose stuck items could not be read;
- a line when three or more receipt readings failed in a day.

**The daily email.** The nightly job sends the list to the sysadmin list while
anything is on it: an item stuck over a day, a late or failing job, an unread
library, or a reading-failure line. The Board address is copied once a stuck item
or a late job has waited over 14 days. The email carries ids, steps and dates
only. An unset address gets nothing, and no one else is emailed instead.

**Retry is manual.** Nothing on the list retries by itself: a stuck item stays
until a person retries it, dismisses it or settles it on its own page.

**Settle on its own page.** A failed QuickBooks step (income, expenses, gifts)
and a receipt whose apply failed have no Dismiss. If someone did the work by hand,
settle the record on the page the list links to: finance skips or matches a
QuickBooks item, and an inventory manager or the Board closes out a receipt. It
then leaves the list. A dismissal recorded earlier no longer hides such an item.

**Dismiss.** Whoever may retry any other item may dismiss it instead, taking it
off the list and out of the daily email. A failed step needs a note saying how it
was handled. A receipt still applying after a failure can't be closed out yet, so
it keeps Dismiss. A dismissed item stays off the list when a later
retry fails; it is listed again only if it succeeds and later fails. A captured
email whose stored copy expired before it was processed stays listed as "expired,
can't be replayed", with Dismiss only.
