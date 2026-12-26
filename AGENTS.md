# AGENTS.md

Orientation for agents working in this repo. The app is a Next.js + Prisma +
PostgreSQL membership/check-in system under `checkin-app/`.

## Editing files

Before a multi-file edit sweep, Read every target file first — batch all the
Reads in one round — then Edit. Don't interleave read/edit/read/edit; the
harness rejects any Edit/Write on a file you haven't Read this session ("File
has not been read yet"), so front-loading the Reads avoids a stall per file.
After a `git merge`/`rebase`/`cherry-pick` (or any external write) touches a
file you're about to edit, re-Read it first — it counts as modified since your
last Read.

## Comments

A code comment describes what the code below it does and why it exists **now**,
in the present tense. Keep it short — usually one line. Prefer making the code
self-explanatory (better names, smaller functions) over explaining it.

- **No history in comments.** Don't narrate how the code got here: no "used
  to…", "previously…", "changed because…", "workaround for the old…", bug/PR
  numbers, TODO-from-2023, or a log of past attempts. That context belongs in
  the PR description and commit message, where it's linked to the diff and
  reviewable — not stranded in the source where it rots.
- **A "why" comment is fine when the reason is non-obvious and still true** —
  an ordering constraint, an external-API quirk, a security invariant. State
  the constraint, not the story of discovering it.
- **Delete stale comments when you touch the code.** A comment that no longer
  matches the code is worse than none.
- If a comment needs multiple paragraphs to make sense, that's usually a signal
  the code or its name should change instead.

Design rationale, regressions-to-learn-from, and past approaches live in
`docs/` and PR history — not in code comments. (This file's own flow-test
section is an example: the failure stories sit in docs, not in the source.)

`docs/comment-rules.md` applies the policy above to the cases that recur in this
repo, as numbered rules a reviewer can cite ("C5"), and includes a checklist for
any PR that adds comments. Read it before a comment sweep, and when a comment is
doing more than describing the line below it. This section wins where the two
disagree.

## Lint and type errors

A suppressed error is an error the next reader cannot see. Fix what the tool is
pointing at, not the fact that it is pointing.

- **Never fix a lint error by disabling the linter.** No
  `// eslint-disable-next-line`, no `/* eslint-disable */`, no
  `@ts-expect-error`, no `@ts-ignore`.
- **Never fix a type error with an `any` coercion.** Type the variables,
  parameters and return signatures properly. Where the type isn't immediately
  obvious, use `unknown` and narrow it, or define the interface.
- **Address the root cause** — the logic, the missing type, the interface that
  wasn't imported — rather than the message.

## No environment values in the repo

No real email address, org domain, store domain, realm or client id, or other
environment target value goes in code, seeds, migrations, tests, workflows, or
their comments. Environment values come from settings: repo variables, env
vars, the app's settings. Tests, seeds and docs use `example.com`,
`example.org` or `example.net`. A committed value can't change without a code
change, and it leaks the org's real accounts.

`scripts/check-env-literals.mjs` catches email addresses, Shopify store domains
and the org's domain, in CI (the `Detect changes` job) and in
`npm run test:affected`; the other values are for review to catch. A legitimate hit goes in
`scripts/env-literals-allowlist.txt` with its reason; its pending section lists
violations that predate the check, and only shrinks.

## Test runners: Jest for the app, Vitest for everything else

Two runners, split by workspace type — no file ever runs under both (issue #228):

- **`checkin-app/` → Jest** (jsdom + RTL + ts-jest + next). The first three
  classes below are Jest; run their commands from `checkin-app/`. The fourth,
  browser e2e tests, runs on Playwright under its own config.
- **`packages/*` and `*-function` → Vitest.** Each such workspace owns its own
  `vitest.config.ts` + `vitest` devDep — no shared root config. Real-Postgres
  integration tiers boot a throwaway container via `@checkin/pg-test-harness`
  (testcontainers), so they need a running Docker daemon and self-skip without
  one.

Root aggregate scripts (run from the repo root): `test` (app Jest, the default),
`test:packages` (`vitest run` across every `packages/*`), `test:functions`
(across every `*-function`), `test:all` (all three), `test:affected` (only the
areas the diff touches, no database or Docker). CI runs the Jest tiers and
the Vitest tier (`package-tests` job) as separate path-filtered lanes. Jest's
`rootDir` is `checkin-app/`, so it never collects a sibling workspace's
`.test.ts` — a Vitest file cannot leak into the Jest run.

Finance libraries (`income`, `expense`, `receipt`, `bulk-donation`,
`workflow-mapping`, `quickbooks`, `money`) keep at least 85% of their non-page
lines covered, measured with the database tier on: `package-tests` runs each
one's `test:ci` (`vitest run --coverage`), and its `vitest.config.ts`
threshold fails the job below the floor.

## Local testing for agents

Locally, run `npm run test:affected` from the repo root and nothing broader. It
tests only the areas your diff touches and needs no database or Docker. The
heavy tiers (the full jest suite, the integration suite, flow tests, and every
package's database tier) come from CI. Do not run them locally to "make sure".
To run a heavy tier for your area (`--db`, `--flow`), first ask your coordinator
or user, and wait for a yes: any Docker-backed or database-backed run needs
one. Never run `--all` or `--wide` unasked. It exits 0 when everything ran and
passed, 1 when a step failed, 2 when every step passed but a cap skipped some
related tests (your diff's own test files still ran; CI runs the rest), and 3
when it refused to start. Exit 2 means your diff's own test files passed, if it
has any, and CI runs the related jest tests the cap skipped; a checkin-app
change with no test file ran no jest test but the source scanners. What each flag
runs, and how a changed file maps to tests: `docs/ops/per-library-testing.md`.

## Test classes

There are **four** classes of tests. Run all commands from `checkin-app/`.

### 1. Unit tests — `*.test.ts(x)`
In-process, no database. `@/lib/prisma`, `next-auth`, and `fetch` are mocked in
`jest.setup.js`. Run: `npm run test:ci` (this is the CI default). These must
never hit a real DB — the prisma mock rejects real calls.

### 2. Integration tests — `*.integration.test.ts`
In-process, but talk to a **real Postgres** via `DATABASE_URL` (the prisma mock
defers to the real client for these). They import service functions directly and
assert DB state. Excluded from the default run. Run: `npm run test:integration`
against a live DB. Each suite self-cleans by a unique `TAG`.

Each jest worker gets its own database, cloned from a freshly migrated template
(`test/integrationGlobalSetup.js`), so workers never share rows. Files within one
worker run in sequence and share its database, so a suite that leaves residue
breaks whichever suite runs after it. The script runs `INTEGRATION_WORKERS`
workers (default 1, CI 3) and recycles a worker once its heap passes 1GB.

### 3. Flow tests — `flow-tests/*.flow.test.ts`  ← read this before adding e2e
**End-to-end user journeys driven over HTTP against a *running* dev server.** No
app imports, no DB access, no mocks — a flow test only `fetch()`es the server and
asserts responses, exactly as a client would. This is how we verify a whole
journey (intake → review → payment, check-in, etc.) wired through the real
routes, auth, and DB together.

- **Config:** `jest.flow.config.js` (node env, **skips `jest.setup.js`** so it
  uses native `fetch` with `getSetCookie` and no prisma/next-auth mocks).
- **Run locally, no setup:** `npm run test:flow:standalone` (from `checkin-app/`)
  — brings up `deploy/docker-compose.flow.yml` (Postgres + seeded dev server),
  runs the suite inside that container, tears down. This is what CI does; use
  it unless you already have a dev server running.
- **Run against a server you already have up:** start the app (`npm run dev`,
  serves `:4000`) against a seeded local DB, then `npm run test:flow`. Bare
  `test:flow` does NOT start anything — it assumes `:4000` is already live and
  fails with a connection error otherwise. Override the target with
  `FLOW_BASE_URL=http://host:port`.
- **Auth:** `flow-tests/helpers.ts` → `loginAs(email)` signs in via the local
  **persona-mint** flow (resolves the seeded persona by its stable email, since
  ids are autoincrement) and returns a cookie jar; `api(session, path, init)`
  is a thin JSON `fetch` wrapper.
- **In CI:** the `Flow tests` workflow (`.github/workflows/flow-tests.yml`) brings
  up `deploy/docker-compose.flow.yml` — Postgres + a **dev-mode** app container
  (`next dev`) — installs, `prisma migrate deploy`, seeds, then runs the flow tests
  inside that container.

**Gotchas (why it's built this way):**
- Flow tests run against the **dev** server (`next dev` in
  `deploy/docker-compose.flow.yml`). Persona-mint login is gated on `CHECKIN_ENV`
  alone (`config.isDevInstance()`), never `NODE_ENV`, so the production image run
  with `CHECKIN_ENV=local` allows it too.
- The server must run with `CHECKIN_ENV=local` (enables persona-mint for any
  caller; under `dev` only a verified org session may mint) and a
  **freshly seeded** DB (`prisma db seed`) — flow tests assume the seed's baseline
  personas/households (e.g. `parent.family2@example.com` is a non-member household
  lead; `boardmember@example.com` is sysadmin+board).
- Flow tests **mutate** seeded state, so they assume a fresh seed per run (CI
  reseeds every run). Don't rely on re-running against the same DB locally.
- `*.flow.test.ts` is excluded from the unit/integration runs (it needs a live
  server) — keep it that way; run it only via `npm run test:flow`.
- `*.shopify-live.ts` (`checkin-app/shopify-live/`) hits the REAL Shopify
  dev store — excluded from every local/CI run; executed only by
  `.github/workflows/vendor-live.yml` (`npm run test:shopify-live`). Dev-store-only
  by a triple guard; see `docs/ops/shopify-live-tests.md`.
  Deliberately NOT named `*.test.ts`: that keeps them structurally invisible to
  every other jest invocation, including scripts that override ignore patterns
  on the CLI (the test:coverage class).
- **No test tier exercises real Google OAuth.** Flow tests authenticate via
  persona-mint (a credentials sign-in), which — with JWT sessions — never
  touches the NextAuth **PrismaAdapter**; the adapter's user methods run only
  inside the live Google OAuth callback. The adapter↔model mapping in
  `checkin-app/src/lib/auth-options.ts` is guarded by tsc (keep the
  `user: prisma.person` reference cast-free) and by
  `src/lib/__tests__/auth-options-adapter.test.ts`. Regression to learn from:
  the Participant→Person rename (#708) left `.participant` in that mapping
  behind an `as` cast — CI stayed fully green while every Google sign-in on
  the dev instance 500'd in the OAuth callback.

**Kiosk flow tier:** `checkin-app/kiosk-flow/*.kiosk-flow.ts` runs the real image
from `client/Dockerfile` on the flow stack, with a throwaway signing key and a
fake `evdev` fed from a pipe. Run it with `npm run test:flow:kiosk`, a Docker-backed
tier: ask first. CI runs it on arm64 for PRs touching `client/**` or kiosk routes.
Its check, "Kiosk image flow tests (arm64)", is required: it runs on every PR and in
the merge queue, and passes at once when no kiosk path changed.
It does not cover the real scanner, Chromium or the host's systemd units.
Its browser tier, `checkin-app/kiosk-flow/*.kiosk-e2e.ts`, drives Chromium on the
kiosk's own page through the same harness (`npm run test:e2e:kiosk`, Docker-backed:
ask first). It runs nightly on arm64 beside the browser e2e run. It does not cover
Chromium on the Pi.

To add a journey: drop a `flow-tests/<name>.flow.test.ts` using `loginAs`/`api`,
keep it to real HTTP calls + response assertions. Prefer routes that don't need
external integrations (Zoho/Shopify/Averity); use the board/admin manual-action
routes to advance flows those would otherwise gate. Real journeys are catalogued
in `docs/backlog/CUJS.md` — start there when choosing what to cover.

### 4. Browser e2e tests — `e2e/*.e2e.ts`
**User journeys driven in a real browser (Playwright) against the flow tests'
stack, serving a production build instead of `next dev`.** They catch what HTTP
cannot see: a page that crashes after its APIs answer 200, an error chip, a tab
that leads to a denial.

- **Config:** `playwright.config.ts` (its own runner; Jest never matches
  `*.e2e.ts`). `e2e/tsconfig.json` maps `@/` and the libraries' `nav` modules
  to source.
- **Run locally, no setup:** `npm run test:e2e:standalone` — brings up
  `deploy/docker-compose.flow.yml`, installs Chromium in the app container,
  runs the suite there, tears down. Pass arguments with `E2E_ARGS`. It is a
  Docker-backed tier: ask first, as for flow tests.
- **Against a server you already have up:** `npm run test:e2e` (targets
  `FLOW_BASE_URL`, default `:4000`; needs `npx playwright install chromium`).
- **Auth:** `e2e/support/session.ts` → `signIn(browser, email)` signs in with the
  flow-test `loginAs` (persona-mint) and loads its cookies into a new browser
  context. Same gotchas as flow tests: `CHECKIN_ENV=local`, fresh seed.
- **Errors:** `e2e/support/pageErrors.ts` → `watchPage(page)` records uncaught
  page errors, red error chips and alerts, 5xx/401/403 API calls, and bounces to
  sign-in or access-denied. Assert its `problems()` are empty after each step.
- **Nav sweep:** `e2e/nav-pages.e2e.ts` opens every page each seeded persona's
  nav shows. The page list comes from `test-support/navPages.ts`, which reads
  the nav section descriptors, so a new tab is covered with no list to update.
- **In CI: nightly, not on PRs.** `.github/workflows/e2e-tests.yml` runs on that
  stack once a night on `main`, and skips when `main` hasn't moved since
  the last green nightly run. It can also be run by hand on any branch (Actions →
  Browser e2e tests → Run workflow). It uploads the report and traces as the
  `playwright-report` artifact. A failing nightly run opens or updates one issue,
  "Nightly browser tests failing", listing the failed tests; the next green run
  closes it.
- A spec that fails because of a real app bug is marked `test.fail()` with the
  bug named, until the fix lands.

## Issue workflow

An issue moves through two legs of work. The **design leg** writes and reviews a
design doc; the **implementation leg** writes and reviews the code. Work that
needs no design skips the design leg. The issue's assignee and its open PRs say
where it is:

| Stage | Assignee | Open PR |
|---|---|---|
| Design being written | design author | none |
| Design in review | none | design PR |
| Ready: design merged, or none needed | none | none |
| Implementation being written | implementer | none |
| Implementation in review | none | implementation PR |
| Done | none | none; the implementation PR merged and closed the issue |
| Not planned | none | none; the issue was closed as not planned |

**Assignment means one thing: someone is working the issue right now.** Only
the two "being written" stages carry an assignee. Never leave one standing as a
soft reservation, and never trust it as the only claim signal.

- **Pick up**: choose an open issue that is unassigned **and** has no open PR
  claiming it. Check for a claiming PR two ways, because a design PR creates no
  closing link: (1) `closingIssuesReferences` on open PRs, or the issue's
  Development panel, finds implementation PRs; (2) open PRs whose title or body
  mention `#NNN` and carry a design doc for it. Assignment is dropped when a PR
  opens, so "unassigned" alone does not mean free. Then assign yourself, whether
  you are writing the design or the implementation.
- **Re-verify before building**: issue bodies go stale. A function may have been
  renamed, a file moved, or callers added since filing. Re-run the blast-radius
  search against current `main` before implementing, and comment any
  corrections on the issue.
- **PR open**: **unassign the issue**, on either leg. The next action belongs to
  reviewers, not the author, and a standing assignment would claim work that
  isn't happening. The open PR is what marks the issue as taken. How the PR
  references the issue depends on its leg:
  - **Design-doc PR**: reference the issue WITHOUT a closing keyword (plain
    `#NNN`, "Design for #NNN"). A closing link here would auto-close the
    issue when the doc merges, with nothing implemented.
  - **Implementation PR**: a closing keyword — `Fixes #NNN`, `Closes #NNN`,
    or `Resolves #NNN` (all three work) — and confirm the link registered via
    `closingIssuesReferences`. Without it the merge closes nothing.
- **Changes requested**: the issue stays unassigned while the author revises.
  The open PR still marks it as taken. Retargeting, rebasing, splitting or
  stacking a PR doesn't change the stage either.
- **Merge**: a merged design PR leaves the issue open and unassigned, ready for
  implementation pickup. A merged implementation PR closes the issue through
  its closing keyword.
- **Rework**: if a PR closes unmerged and the work must be redone, or the
  implementation shows a merged design is wrong, the issue goes back to the
  matching "being written" stage. Comment on the issue saying what was
  abandoned and why; nothing else records that a second pass happened.
- **Done is final**: a regression in shipped work is a new issue that
  references the old one, never a reopen.
- **Not doing it**: when we decide not to do an issue, close it as not
  planned, with a comment giving the reason.
- **Priority**: never set an issue's Priority to Urgent. Urgent means a person
  has decided the issue jumps the queue, so it is a human's call; an agent may
  propose it in a comment.
- **Record linkage**: when an issue relates to another issue or a PR (it
  supersedes or duplicates it, is superseded by or blocked on it, or is the PR
  that will close it), say so in a comment on the issue. An issue whose only
  implementation PR closed unmerged looks, from its assignee and PRs alone,
  like one nobody has touched; the comment is how the stale claim gets caught.
- **Stamp agent comments**: anything an agent writes on an issue or a PR ends
  with a line naming the agent that wrote it, `_Posted by <agent>._`, so a
  reader can tell a machine's reading of the code from a person's decision.

## Your own open PRs

Before opening a PR, search open **and recently closed** PRs for the same fix —
by the file you are about to touch and by the finding, not just by title. If one
exists, that PR *is* the work: push to its branch. A second PR for a fix that
already has one is never the right move, whoever opened the first.

An open PR you authored carrying **CHANGES_REQUESTED**, or unresolved review
comments, is your next task — ahead of any new finding. Address it or argue it
on the thread. Do not leave it and start something else.

- **Never re-file instead of revising.** Abandoning a reviewed PR and opening a
  fresh one with the same fix launders unaddressed feedback into a clean slate:
  the same review gets written twice and the defect the first review named ships
  anyway. This is the failure to avoid, and it has happened: #1479 was told on
  2026-08-03 that its `sandbox` value broke the dev mail viewer's link
  click-through; #1617 arrived six days later with the identical flags, the
  identical claim that links stayed clickable, and no reference to #1479.
- **Disagreeing is fine; ignoring is not.** If you think a review is wrong —
  including on security grounds, and including when the reviewer is not the
  repo owner — say so on the PR and let the owner settle it. Unwillingness to
  take a reviewer's advice is not a licence to re-file: silence plus a duplicate
  reads as feedback evasion, and it costs the reviewer the same work twice.
- Same rule for a finding already **rejected**. Re-raising it needs new evidence
  named in the body, not a new PR number.
- **A later release waits for the earlier one to reach prod.** When a design
  names releases that must reach prod in a set order, such as code that stops
  reading a column and then a later `DROP COLUMN`, the later release's PR
  stays unopened or in draft until the earlier PR has merged and a published
  release has deployed it to prod. Merging to `main` deploys only dev; prod
  deploys from a published release, so every PR merged since the last release
  reaches prod at once, and two ordered PRs merged before the same release
  lose their order. A draft opened early is based on `main`, not on the
  earlier PR's branch.
- **A table or column drop ships only in a `vX.Y.0` release**, never in a
  patch release. Its PR stays in draft, or unmerged, until that `.0` release is
  being cut (`docs/ops/DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md` rule 3).

## AI review and approval

Every PR carries the **`ai-review`** label. Add it when you open the PR, or
when you mark a draft ready for review. The label starts the OpenRouter AI
review (`.github/workflows/openrouter-pr-review.yml`); without it no AI review
runs. Applying a label needs triage access, so the public cannot trigger it.

The approval sequence for each PR:

1. **AI review round.** Routing picks the review checklists and the model, the
   review posts, and a completeness check may rerun it once on a stronger
   model. It usually finishes in under ten minutes. Every later push re-reviews
   while the label stays on.
2. **Agent and human reviews start after the AI review posts**, and build on its
   findings instead of repeating them. Reply on its threads: fixed (name the
   commit), or accepted or disputed with a reason. Settled threads stay settled
   in later rounds, because each AI review reads the PR's review history.
3. **Recommendation.** The final AI review carries a
   `Recommendation:` line (approve, comment or request changes) and, for
   approve, the `ai-recommends-approve` label. It is advisory only.
4. **Approval is a maintainer's.** A maintainer approves after reading the AI
   review and the other reviews. The AI review never submits an approval.

To ask for a stronger reviewer, say so in the PR description or a comment (for example "please use the Argon lane"). Only text from maintainers and collaborators counts; the decision model grants it unless the change is trivial, and never lowers the tier.

Remove `ai-review` only to stop further reviews on a PR, for example while it
is parked. Each run spends the OpenRouter key.

## Reviewing a PR

A review comment earns its place only if a careful human reading the diff would
**miss** the problem. Everything the merge itself surfaces is already known —
saying it again is noise the reader has to scroll past to find the real finding.

Do **not** comment on:

- **Merge state** — behind `main`, needs a rebase, conflicts, stale branch. The
  merge box says this.
- **CI state** — failing tests, lint, type errors, coverage drops. The checks
  say this, with the actual output.
- Anything else a bot or the GitHub UI already reports on the PR.

Do comment on what only reading the code reveals — a silent behavior change, a
missed caller, a broken invariant, a data-loss or security hole, a migration
that isn't safe against the old code still serving traffic.

Exception: a mechanical failure is worth a comment when the **cause** is
non-obvious and named — "these three tests fail because the rename missed
`scopeBindings.ts`" is a finding; "tests are broken" is not. Nothing to say
means say nothing, or approve.

## Docs map

Read these before changing the relevant area — start here, then follow links.

When a change would conflict with an organisational policy, stop and escalate to the owner.

**Domain rules — read first.** The Board and operations decisions a change must respect are kept outside this repo. Read the relevant domain before changing behaviour in it. If a change contradicts a rule, raise it rather than quietly going ahead; a Policy-tier rule can't be changed in a PR. A session that changes a rule edits it there itself, and never quotes or links it from this repo, a PR or an issue.

**Docs and conventions**
- `docs/DOCUMENTATION_STANDARD.md` — how documentation is organised, written, and retired: the document classes and the working-doc lifecycle (write it in `docs/in-design/`, delete it at merge). Read before writing or moving any doc.
- `docs/conventions.md` — how we build, independent of any domain.
- `docs/comment-rules.md` — which comments to keep and which to delete, as numbered rules a reviewer can cite, plus a checklist for any PR that adds comments. Read before a comment sweep; the Comments section above is the policy it applies. Its `docs/comment-rules-rationale.md` carries the arguments behind the contested rules, for changing one rather than following it.

**Project-wide**
- `README.md` — what the app is + Quick Start; OS setup: `docs/setup/SETUP_LINUX.md`, `docs/setup/SETUP_MACOS.md`.
- `docs/backlog/CUJS.md` — **critical user journeys**, per step with state tags (the basis for flow tests); `docs/backlog/INDEX.md` is the gap inventory behind it.
- `CONSTITUTION.md` — project principles//ground rules.
- `docs/WRITING_STANDARD.md` — how agents write: docs prose, PR/issue bodies, review comments, session replies. Voice only; the Comments section above still governs code comments.
- `GEMINI.md` — instructions for another agent (Gemini); keep cross-consistent with this file.
- `TRADEMARKS.md` — naming/brand constraints.

**Operations** (`docs/ops/`)
- `docs/ops/dev-instance.md` — the `CHECKIN_ENV` prod/dev/local model, persona-mint/impersonation, and the dev dashboard's seed macros / reset / ledger (read before touching auth/env, or before adding anything that must not exist in prod).
- `docs/ops/production-runbook.md` — how to deploy to production and roll back.
- `docs/ops/quickbooks-go-live.md` — the ordered steps for turning on QuickBooks posting in production.
- `docs/ops/shopify-dev-store.md` — the Shopify dev store and its webhooks in dev and local.

**Security** (`docs/security/`)
- `SECURITY-POLICY.md` — the response-stripper / `@sensitivity` registry rules (read before adding API responses or schema fields).
- `pentest_findings_2026-04-21.md` — prior findings.
- **Boundary isolation rule**: the handler/registry layer (`checkin-app/src/security/`) exists to make the data policy easy to AUDIT — it is not a substitute for careful route management (tight selects, deliberate response shapes). Any change to the boundary itself — registry grants, token grammar, handler/stripper, scope bindings, or a re-tier of an existing field's `@sensitivity` — must ship **in its own PR** (tests/docs/schema annotations may accompany; no app/feature code). New registered route: land the registry entry PR first (an unused `defineRoute` is inert), then the route PR. A new verb on an existing route file: the registry PR also adds a `// registry-first: <VERB>` line to that file (the only route-file change the isolation check accepts), and the route PR replaces the line with the handler. A registered verb a route serves through `withAuth`/`withKiosk`/`withCron` or bespoke authz warns while its key is in `checkin-app/scripts/legacy-authz-routes.txt`, and errors once it is not; the route PR that converts it removes that line. CI-enforced by `.github/workflows/security-boundary-isolation.yml`. `checkin-app/src/middleware.ts` counts as a boundary file — it is the site-wide org-login/access gate and nothing imports it, so deleting or renaming it leaves tsc and the build green; a PR touching it ships alone. Security *tests* (`src/security/__tests__/`) are companions, not boundary files. One exception, for decommissions: a boundary diff that only removes *whole* entries whose subjects cease to exist in the same PR (model dropped from schema, route file/verb deleted) may ship with the drop migration and the route files of the removed registry entries — no other deletion — certified fail-closed by `checkin-app/scripts/check-boundary-decommission.js`; see `docs/ops/DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md` rule 7.
  - **Stacking hazard — base the route PR on `main`, not on the registry branch.** Registry-first means two PRs, and stacking the second on the first strands it: when the registry PR merges, the route PR still targets a branch tip nothing will ever merge, while GitHub reports it `MERGED` once you merge it there. Its code never reaches `main`, and a closed PR cannot be retargeted — recovery is a cherry-pick into a fresh PR. This happened to #1447 (stranded on `claude/registry-turning-18` behind #1490; re-landed as #1495). **After any stacked merge, confirm the files are on `main`** (`git show origin/main:<path>`) rather than trusting the PR state.

**Deploy & migrations** (`docs/ops/`)
- `DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md` — infra rules + order of operations for schema migrations vs. deploys (read before writing a migration); `.claude/skills/migration-safety/` fires this as a checklist whenever a migration is being built.
- `MIGRATION_COALESCE_FLOW.md` — the migration-coalesce script (`checkin-app/scripts/coalesce-migrations.ts`) for squashing a long unreleased tail, and the dev/prod ledger-reconcile procedure.

**Architecture** (`docs/architecture/`)
- `BACKGROUND_CHECKS.md` — how a clearance is recorded, and where a background-check date carried by a person merge came from (read before touching clearance or person-merge code).
- `PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md` — single-pool Shopify capacity model + the scholarship hold-ledger state machine (read before touching `Program`/`ProgramParticipant` capacity or payment-plan logic).
- `PROGRAM_ROLLOVER.md` — the chain of runs, "Start next run", leader reservations and the family's confirm, and the nightly summary, reminders and release (read before touching `previousRunId`, `RESERVED` places or the reservation sweep).
- `MEMBERSHIP_YEAR.md` — the year a joining application, renewal or agreement is for, stored when it opens, beside the year a payment bought (read before touching membership years, renewals or the membership checkout).
- `EMAIL_TEMPLATES.md` — how every email is sent through `sendTemplated`: registry defaults, Board overrides, what an editor can write, and what stays with the caller (read before adding or changing an email).
- `RECEIPT_PIPELINE.md` — one receipt from arrival to its QuickBooks entry: each hand-off between the receipt, workflow-mapping, expense and bulk-donation libraries, and the host file that binds it.

**Subprojects** (each has its own `README.md`)
- `client/` — the Raspberry-Pi kiosk client (Python).
- `packages/*` (e.g. `pg-test-harness`, `telemetry`), `layers/prisma-runtime/`, and the Lambda `*-function/` dirs — see the README in each; `s-read-function/` also has `FUTUREWORK.md`.
