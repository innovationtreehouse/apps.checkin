# One column for a place's fee-help request

Design for replacing the two request flags on a program place with one column. Code read at `main` `3a79ef338`. Paths are under `checkin-app/src/` unless they say otherwise. No code, no migration and no production data were read or written.

## Problem

A family that cannot pay a program's fee asks for help: a scholarship or a payment plan. Finance then approves or refuses the ask. The app records where that ask stands on the family's place in the program, together with whether the place has taken a seat out of the store's stock.

It records those facts as three independent switches beside the place's status, so the database will store 32 combinations, of which 7 mean anything. The other 25 are contradictions, such as an ask that is both waiting for finance and already refused, or a refusal on a place that is already paid. Nothing in the database stops a bug or a half-finished write from storing one. Instead the app carries four written rules and a nightly scan that look for contradictions after the fact, and a few screens quietly skip rows they can't name.

Worse, whether finance's refusal is final depends on a stock write, not on the refusal. A request normally takes a seat out of stock as it is sent. If that stock write fails, the request still goes to finance, but without the seat. Finance refusing a request that holds a seat records the refusal, and the family can't ask again. Finance refusing one whose stock write failed records nothing on the place, so the family can ask again the same day. The family and finance can't see which of the two happened.

Two of the switches also outlive the ask. A family refused and then paying keeps the refusal on its paid place; a family whose ask was never decided and then paid keeps the open ask. Nothing reads those leftovers as state, but every new reader has to know to ignore them.

## Objective

The database refuses every combination that means nothing. A place's ask is one value, `NONE`, `OPEN` or `DENIED`, and it is `NONE` on every place that is not awaiting payment. A refusal is `DENIED` whether or not the request ever held a seat. The four rules, the nightly scan's enrollment half and its repair job are deleted rather than kept.

## Executive summary

- **Families and finance:** one visible change. Refusing a request whose stock write failed now blocks a second request, as every other refusal already does. Every other screen, email, queue and count shows what it shows today; a request whose stock write failed still lands in the Board's holds queue, and a family refused without a held seat still gets the unpaid reminders.
- **Storage:** `isPaymentPlanRequested` and `paymentPlanDeniedAt` on `ProgramParticipant` become one enum column, `feeHelpRequest`. `inventoryHeldAt` stays: it is live on `main` (see "The hold columns"). Two `CHECK` constraints make every meaningless shape unwritable; with the enum, exactly 8 named states remain storable: today's 7 and PENDING_DENIED, a refused place that never held a seat.
- **Deliberately unchanged:** the membership side (`OrgMembershipProcess.isPaymentPlanRequested` is a different model), `scholarshipRequestKind`, the seven existing state names and every transition in `enrollmentState.ts` except the refusal of a hold-failed request, and the response field `isPaymentPlanRequested` that `/api/programs/mine` sends the family, so no security-boundary PR is needed.
- **Cost:** four releases. The first two carry migrations; the third is code only; the fourth drops the two old columns. Two gates need a person: the nightly lifecycle report must show no I1–I3 enrollment violations in production before the second release merges, and refusals with no decision audit row must be counted before the fourth.

## The new shape

```prisma
enum FeeHelpRequest {
  NONE
  OPEN
  DENIED
}

model ProgramParticipant {
  /// Where the family's scholarship or payment-plan ask stands. NONE on every
  /// place not awaiting payment. Same tier as the flags it replaces.
  /// @sensitivity:hardship
  /// @financeMark
  feeHelpRequest FeeHelpRequest @default(NONE)
  // inventoryHeldAt unchanged
}
```

The name says what the column means. `isPaymentPlanRequested` is an umbrella flag that a scholarship ask also sets (`docs/VOCABULARY.md`, Money), so carrying its name forward would carry the confusion too.

### The 8 states, old and new

| State | status | held (`inventoryHeldAt`) | Old `req` | Old `den` | New `feeHelpRequest` |
|---|---|---|---|---|---|
| RESERVED | RESERVED | null | any | any | NONE |
| PENDING_UNPAID | PENDING | null | false | null | NONE |
| PENDING_HOLD_FAILED | PENDING | null | true | null | OPEN |
| PENDING_HELD | PENDING | set | true | null | OPEN |
| PENDING_HELD_DENIED | PENDING | set | false | set | DENIED |
| PENDING_DENIED (new) | PENDING | null | false | null today (#2927 stamps nothing) | DENIED |
| ACTIVE | ACTIVE | null | any (lingers) | any (lingers) | NONE |
| WITHDRAWN | WITHDRAWN | null | any (lingers) | any (lingers) | NONE |

The existing state names stay. Each request value now has a held and an unheld form, and the pairs differ only by the hold, which is a stock fact, not a request fact: HOLD_FAILED and HELD for `OPEN`, DENIED and HELD_DENIED for `DENIED`.

PENDING_DENIED is where finance's refusal of a hold-failed request lands (`denyUnheld`). Today that refusal clears the request and leaves PENDING_UNPAID, so the family can ask again, while refusing a held request blocks a second one (#3543): whether a refusal is final depends on whether a stock write succeeded. Under this design a refusal is the same value whatever the stock ledger did, so the request route's "already refused" check (`request-payment-plan/route.ts:111`) refuses both. PENDING_DENIED behaves like PENDING_UNPAID everywhere else: the non-payment sweep warns it, the household sees "Complete enrollment", it can pay, be enrolled by hand, withdraw or be removed, and neither payment-plan queue lists it. That keeps the reminder behaviour #2927 gave these families.

Rows refused this way before release 1 carry no trace of the refusal on the place, only in the audit log, so they backfill as `NONE` and those families can still ask again once. The design doesn't infer a refusal from the audit log; a person can re-refuse.

### The constraints

```sql
-- An ask exists only on a place awaiting payment.
CHECK ("feeHelpRequest" = 'NONE' OR "status" = 'PENDING')
-- A hold is taken only by an ask, on a place awaiting payment (old I1, I2, and the "held, no ask" half of I3).
CHECK ("inventoryHeldAt" IS NULL OR ("status" = 'PENDING' AND "feeHelpRequest" <> 'NONE'))
```

Counted: 4 statuses × 3 asks × 2 hold values is 24 storable shapes. The first constraint leaves 3 for the statuses other than PENDING; the second leaves 5 of the 6 PENDING shapes. That's 8, the table above, and 16 refused. There is no constraint tying a refusal to a hold: old I4 is dropped as a rule, not moved into the database. The enum alone removes the "requested and refused at once" contradiction; the constraints remove the rest. The repo already uses table `CHECK`s (`20261107120000_ops_incident`, `20261120120000_emergency_contact_trimmed`). Prisma neither models nor diffs them, so the CI drift check is unaffected.

A `CHECK` in Postgres is checked per statement and can't be deferred. Every write must therefore move a row from one legal shape to another in a single statement. One write today doesn't: withdrawal sets `WITHDRAWN` and then, in a second statement, clears the hold (`withdrawEnrollment`, `lib/programs/enrollmentCommands.ts:216-229`). Between the two the row is WITHDRAWN and held. The command changes to lock the row, read whether it holds, and write status, `endedAt`, hold and ask in one update. The row lock keeps today's guarantee that a concurrent request can't take a hold between the read and the write.

### The writes, after

The `ENROLLMENT` machine (`lib/programs/enrollmentState.ts`) keeps every step and every event; only the columns change.

| Step | `where` gains | `data` gains |
|---|---|---|
| requestFlag | `feeHelpRequest: NONE` (replaces `req false, den null`) | `OPEN` |
| takeHold | `feeHelpRequest` in `NONE`, `OPEN` | `OPEN` |
| requestWithoutHold | `feeHelpRequest: NONE` | `OPEN` |
| retryWithoutHold, manualHold | `feeHelpRequest: OPEN` | none |
| approveHeld, approveUnheld | `feeHelpRequest: OPEN` | `NONE` |
| denyHeld | `feeHelpRequest: OPEN` | `DENIED` |
| denyUnheld | `feeHelpRequest: OPEN` | `DENIED`; event `to` becomes PENDING_DENIED |
| activateHeld, activateUnheld, enrollByHandHeld, enrollByHandUnheld | none | `NONE`, which ends the leftovers on paid places |
| withdraw | none; now one statement (above) | `NONE`, held cleared |
| reenrollPaid, reenrollComp, confirmPaid, confirmComp | none | `NONE` |
| releaseWithdrawnHold | deleted; folded into withdraw | |

The machine's events admit PENDING_DENIED wherever it admits PENDING_UNPAID except `apply` and `holdFailed`: `activateUnheld`, `enrollByHandUnheld`, `withdraw`, and the removal transitions. `apply` and `holdFailed` match only `NONE` (and `apply` also HOLD_FAILED's `OPEN`), so a refused place can't re-request. `takeHold` needs its own clause because the request path runs it after `requestFlag` in the same transaction (`requestPaymentPlanWithHold`, `lib/programs/enrollmentCommands.ts:27`). Today it matches any unheld PENDING row, which is safe only because every refused place is held. PENDING_DENIED is unheld, so without the clause a refusal that commits between the route's read and its write would be reopened as PENDING_HELD with a fresh -1. `OPEN` stays admitted because `requestFlag` writes `OPEN` before `takeHold` runs in the same transaction, so a fresh request arrives at `takeHold` already `OPEN`, and so a hold-failed request can still take its hold. The non-payment sweep's filter becomes PENDING_UNPAID or PENDING_DENIED.

### What disappears

| Today | After |
|---|---|
| I1 ACTIVE ⇒ not held; I2 held ⇒ PENDING | Second constraint |
| I3 PENDING and held ⇒ exactly one of awaiting or refused | The enum plus the second constraint |
| I4 PENDING and not held ⇒ not refused | Dropped: PENDING_DENIED is legal |
| `validate()` and `INVARIANTS` | Deleted |
| `classify()` returning null for an off-diagram row | Total; it can't meet one |
| `enumerateEnrollmentRows()` over 32 shapes | Over the 24 the types allow; tests assert Postgres refuses the 16 illegal ones |
| Whether a refusal sticks depending on the stock write | Gone: one value, `DENIED` |
| The enrollment half of `scanLifecycleViolations` (`lib/lifecycleDrift.ts:48-109`, the ProgramParticipant loop) | Deleted; the membership half stays |
| The I1 repair: `releaseStrandedHold` and its caller in the nightly reconcile (`lifecycleDrift.ts:122-177`) | Deleted |
| `req` and `den` left on paid and withdrawn places | Gone |

## The hold columns

**Verdict: not dead on `main`, so `inventoryHeldAt` survives this design. It dies only if the Board keeps claim-first, and that design already removes it in its own contract step. After this design the hold decides stock and nothing about the request: whether a refusal sticks, which queue a request sits in apart from the Board's holds queue, and whether a request is open all read `feeHelpRequest`.**

The question was whether every claim takes a hold. None does. No path that creates or fills a place writes `inventoryHeldAt`: the claim and re-enrollment (`app/api/programs/[id]/participants/route.ts:253`, `:274`), reserve and confirm (`reservePlace`, `confirmReservedPlace`), and enroll by hand (`activateByHand`) all leave it null or clear it. A comp or outside payment records its seat in `seatTakenWithoutSaleAt` instead. Only two writes take a hold:

| Writer | Where |
|---|---|
| A fee-help request: the request flag, the hold stamp and a −1, in one transaction | `requestPaymentPlanWithHold`, `enrollmentCommands.ts:26`; called at `app/api/programs/[id]/request-payment-plan/route.ts:155` |
| The Board confirming a hold on a request whose −1 failed | `confirmManualHold`, `enrollmentCommands.ts:127` |

So the "hold" is a fee-help request's own −1, not a claim hold. The store switch (`BoardSettings.programStoreClosedAt`, `lib/programs/storeSwitch.ts`) does not stop it: while the store is closed the stock writer drops raises only (`lib/shopify/stock.ts:656`, `:707`), so the request's −1 is still recorded and the stamp still written.

Readers that still decide something:

| Reader | What it decides | Where |
|---|---|---|
| `countStockTakenSeats` | Store stock at re-count: capacity minus ACTIVE, HELD and HELD_DENIED places | `lib/program/capacity.ts:13`; called by the store reopening (`storeSwitch.ts:125`), re-arm (`lib/programs/update.ts:527`) and initial stock (`app/api/programs/[id]/sync-shopify/route.ts:118`) |
| Removal and withdrawal | Whether the exit returns +1 | `capacity.ts:106`; `withdrawEnrollment` |
| Activation on payment | The +1 that offsets a held seat's second unit | `activateOnPayment`, `enrollmentCommands.ts:151`; `publicStockDelta`, `lib/programs/activateEnrollment.ts:86` |
| Approval | Whether to stamp `seatTakenWithoutSaleAt`, so a later exit returns the seat | `approvePaymentPlan`, `enrollmentCommands.ts:61-76` |
| Enroll by hand | The same stamp for a held place | `activateByHand`, `enrollmentCommands.ts:169-182` |
| Payment-plan queues and the finance badge | Finance's queue vs the Board's holds queue | `app/api/finance-ops/payment-plans/route.ts:30`; `lib/nav/todoCounts.ts:565` |
| The request route | A concurrent request already holding | `request-payment-plan/route.ts:186-188` |

The store switch is a trial with a set end, and turning it off re-counts stock through `countStockTakenSeats`. While that can happen, the hold decides real numbers. If the Board keeps claim-first, its step 6 removes the stock writer from every caller and its step 8 drops `inventoryHeldAt`, `seatTakenWithoutSaleAt` and the carry columns (`docs/in-design/CLAIM_FIRST_PROGRAM_SEATS.md`, Rollout). Dropping `inventoryHeldAt` drops the second constraint with it (Postgres drops a table constraint that names a dropped column). Then HOLD_FAILED merges with HELD, and DENIED with HELD_DENIED: 6 shapes remain, PENDING with `NONE`, `OPEN` or `DENIED` plus the other three statuses. One reader of the hold also goes then: the held-and-refused place's exemption from non-payment warnings (below).

One request-side effect of the hold remains after this design, kept on purpose: a held, refused place (HELD_DENIED) gets no non-payment warnings and has no expiry (`PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md` §4), while an unheld refused place (PENDING_DENIED) is warned like any unpaid place. Both are today's behaviour. Making them one rule is the owner's call and doesn't need storage changes.

## Every reader and writer of the two retired columns

At `3a79ef338`, ProgramParticipant only. Each moves to `feeHelpRequest` in release 2 unless noted.

| File | Use |
|---|---|
| `lib/programs/enrollmentState.ts` | `STATES`, `toRow`, `classify`, `INVARIANTS`, the `ENROLLMENT` steps, `enumerateEnrollmentRows` |
| `lib/programs/enrollmentCommands.ts` | Every write above, and the audit `newData` it builds from them |
| `app/api/programs/[id]/request-payment-plan/route.ts` | Refuses a refused ask (`:111`, `:195-197`), now including PENDING_DENIED; the concurrent-hold check (`:186-188`) |
| `app/api/finance-ops/payment-plans/route.ts` | Queue filters, through `STATES` |
| `app/api/cron/pending-participants/route.ts` | Non-payment sweep owns PENDING_UNPAID, through `STATES`; gains PENDING_DENIED |
| `lib/nav/todoCounts.ts` | Household to-do: "awaiting finance" vs "complete enrollment" (`:278`, `:311`); finance badge (`:565`) |
| `app/api/programs/mine/route.ts`, `app/my-activities/programs/page.tsx` | The family's pill. The route keeps sending `isPaymentPlanRequested`, now `feeHelpRequest === 'OPEN'` |
| `lib/finance/paymentPlanHistory.ts` | Past decisions: audit rows matched by their `newData` keys (`:15-20`, `:46-58`), and the stamp fallback on `paymentPlanDeniedAt` (`:66-93`). A no-hold refusal already audits as `reason: payment_plan_denied_no_hold`; after release 3 it audits as `feeHelpRequest: DENIED` like a held one |
| `lib/lifecycleDrift.ts` | The scan and I1 repair; deleted |
| `security/generated/classifications.ts` | Two fields and their `@financeMark` entries; regenerated |
| `security/myActivitySyntheticClassifications.ts` | Classifies the family-facing `isPaymentPlanRequested`; untouched, because the response key stays |
| `docs/VOCABULARY.md` (Money), `docs/architecture/PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md` §3, `docs/generated/lifecycle/enrollment.md` | Text that names the flags or regenerates from `TRANSITIONS` |

No shell script, seed file, flow test, browser test or `shopify-live` test names either column. The dev seed (`lib/dev/seed-helpers.ts:537`, `:673`) and person merge (`lib/person/merge/execute.ts:453`) write rows without naming them, so the default covers them.

**Audit rows don't change.** Decisions written before release 3 carry `isPaymentPlanRequested` and `paymentPlanDeniedAt` in `newData`; later ones carry `feeHelpRequest`. `PROGRAM_DECISION_AUDIT` and `programAuditOutcome` must match both shapes for good, since audit rows are never rewritten.

## Releases

Per `docs/ops/DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md`: migrations finish before the rolling deploy, and the previous release keeps serving through the drain window. Each release below is safe for the one before it. A later release's PR stays in draft until the earlier one is in production (`AGENTS.md`, Your own open PRs).

| Release | Migration | Code | Why it is safe for the release before |
|---|---|---|---|
| 1. Expand | Create the enum; add the column `NOT NULL DEFAULT 'NONE'`; backfill (below) | Every write sets `feeHelpRequest` as well as the old flags; withdrawal becomes one statement. Readers unchanged | Additive (rule 1). The old code never writes the column; an insert gets the right default, and an update it makes leaves the column stale until release 2's backfill |
| 2. Switch readers | Re-run the backfill; add the two constraints | Every reader in the table above moves to `feeHelpRequest`, which is when a no-hold refusal starts blocking a resend; writes still set both; history matches both audit shapes. `PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md` §3 Denial is rewritten in the same PR | Release 1 code writes both and moves rows only between legal shapes, so it passes the constraints. Its reads use the old flags, which release 2 still keeps true |
| 3. Stop old writes | None | Writes stop setting the old flags; `validate`, the scan's enrollment half and the I1 repair are deleted. The schema still lists both columns, so the drift check holds | Release 2 code reads only `feeHelpRequest` |
| 4. Contract (a `vX.Y.0` release) | Drop `isPaymentPlanRequested` and `paymentPlanDeniedAt` from `ProgramParticipant` | Schema fields and their tests removed; classifications regenerated | Release 3 code neither reads nor writes them (rule 3) |

In release 1 `denyUnheld` writes `DENIED` to the new column while the old flags keep today's values (request cleared, no stamp), so old-flag readers still see PENDING_UNPAID. That is why the backfill below keeps a `DENIED` it finds on an unheld, unrequested place.

Releases 1 and 2 can't merge: release 1's drain window leaves rows whose column the old code made stale. Releases 2 and 3 can't merge either: release 1 code in release 2's drain window still reads the old flags.

The backfill, idempotent, so release 2 repeats it to correct release 1's drain window:

```sql
UPDATE "ProgramParticipant" SET "feeHelpRequest" = CASE
  WHEN "status" <> 'PENDING' THEN 'NONE'
  WHEN "isPaymentPlanRequested" THEN 'OPEN'
  WHEN "feeHelpRequest" = 'DENIED' THEN 'DENIED'
  WHEN "paymentPlanDeniedAt" IS NOT NULL THEN 'DENIED'
  ELSE 'NONE'
END::"FeeHelpRequest";
```

Every migration is wrapped in `BEGIN;` / `COMMIT;` (rule 5).

### Gates a person runs

1. **Before release 2 merges:** the nightly lifecycle report (System Status → Problems) shows no I1, I2 or I3 ProgramParticipant violations in production. I4 rows (refused, unheld, written before #2927) are now legal and backfill to PENDING_DENIED. Any other off-diagram row would fail `ADD CONSTRAINT`, and a failed migration blocks every later deploy until someone resolves it (rule 6). The claim-first design's step 5b asks for the same clean report; doing it once serves both.
2. **Before release 4 merges:** count refused places with no decision audit row: `paymentPlanDeniedAt` set, no matching `ProgramParticipant` audit row under `PROGRAM_DECISION_AUDIT`. The Past view's stamp fallback (`paymentPlanHistory.ts:80-93`) dates those decisions from the column being dropped. If the count is zero, the fallback's refusal half goes with the column. If not, the owner chooses between keeping the date and showing those rows undated; the design doesn't invent an audit row.

### Migration-safety checklist

| Item | Answer |
|---|---|
| 1. Destructive? | Only release 4's two `DROP COLUMN`s, two releases after the cutover |
| 2. Non-TS readers | None in scripts, seed, flow, e2e or `shopify-live`. Audit `newData` keys handled above. `VOCABULARY.md` updated in release 2 |
| 3. Rename? | No; a new column, backfilled |
| 4. Wrapped? | All three migrations |
| 5. Index? | No query filters on the column alone; every filter also names `programId` or `status` |
| 6. Other open schema PRs | Check timestamps at each release's PR |
| 7. Sensitivity | New field at `hardship` with `@financeMark`, the tier of both flags it replaces |
| 8–9. | Green `migration-safety.yml` is necessary, not sufficient; gate 1 covers the populated-data risk the job can't see |

## Boundary and `@sensitivity`

**No security-boundary PR is needed.** The isolation check treats `src/security/generated/` and `schema.prisma` annotations as companions, and flags only a re-tier of an existing field (`.github/workflows/security-boundary-isolation.yml`, `is_boundary` and the re-tier scan).

- Release 1 adds a field at `hardship` with `@financeMark`: an additive classifications change, exempt by design. The `marks` list gains `feeHelpRequest`; anything finance-marked is stripped from other roles the way both flags are today.
- Release 4 removes two fields from the generated map and from `marks`. Removal isn't a re-tier.
- The family-facing `/api/programs/mine` keeps its response key `isPaymentPlanRequested`, so `security/myActivitySyntheticClassifications.ts` doesn't change. Renaming that key would change a boundary file and would ship first, alone.

If review prefers a different tier for the new column than the flags it replaces, that re-tier is a boundary change and goes in its own PR ahead of release 1.

## Tests to change

| Release | Tests |
|---|---|
| 1 | `lib/lifecycle/__tests__/enrollmentGuards.integration.test.ts`: every write leaves `feeHelpRequest` as the table above says. New: withdrawal from a held place is one statement and returns +1 once; `denyUnheld` writes `DENIED`; `takeHold` matches no PENDING_DENIED row. `app/__tests__/enrollmentStateOracle.integration.test.ts`: the backfill maps every one of today's 32 shapes as the `CASE` says. The new field joins the lists in `hardship-tier-strip`, `program-participant-payment-method-strip` and `noRawStatusWrites` (`MACHINE_COLUMNS`) |
| 2 | `lib/programs/enrollmentState.test.ts`: `STATES`, `classify` over 24 shapes. New integration test: Postgres refuses each of the 16 illegal shapes by constraint name. `deniedRequest.test.ts` gains the hold-failed refusal: a second request answers 409. `cronPendingParticipants` warns a PENDING_DENIED place and still skips HELD_DENIED. Route and library tests that build fixtures or assert the flags: `programPaymentPlansAPI`, `scholarshipDecisionAudit`, `paymentPlanPastAPI`, `programsParticipantsAPI`, `programEnrollByHand`, `programOrderSeatCap`, `programsHouseholdEnrollment`, `programsIdAPI`, `webhookShopify`, `activateEnrollmentRedelivery`, `cronPendingParticipants`, `navTodoCountsAPI` (all `app/__tests__/*.integration.test.ts`), `__tests__/programLifecycle.integration.test.ts`, `request-payment-plan/__tests__/deniedRequest.test.ts` and `stockRaces.test.ts`, `lib/programs/__tests__/activateEnrollment.test.ts`, `lib/finance/__tests__/paymentPlanHistory.test.ts` (both audit shapes), `my-activities/programs/__tests__/page.test.tsx`. `lifecycleReconcile.integration.test.ts` loses its enrollment cases, because the constraints refuse the rows they seed. Security tests that list the fields: `payment-plans-strip`, `finance-view-marks`, `my-activity-reads` |
| 3 | `noRawStatusWrites.test.ts` and `lifecycleStatusLiteralAllowlist.test.ts` drop the stranded-hold repair's entries; `lib/lifecycle/__tests__/stepMachine.test.ts` fixtures |
| 4 | Remove the old fields from every fixture above |

Membership tests that name `isPaymentPlanRequested` (`membershipPaymentPlansAPI`, `membershipPaymentPlanRace`, `lib/membership/__tests__/*`, `intake-reads`) are about `OrgMembershipProcess` and don't change.

## For the owner to confirm in review

1. **Every refusal blocks a second request**, held or not. This reverses the re-ask half of #2927 and keeps its reminder half. If the owner wants today's asymmetry instead, `denyUnheld` keeps writing `NONE`, PENDING_DENIED never exists, and a third constraint (no `DENIED` without a hold) brings the count back to 7.
2. **Held, refused places stay unwarned** while unheld ones are warned, as today. Unifying them is a separate rule change.

## Alternatives considered

- **Enum only, no constraints.** Removes 8 contradictions and leaves 16 storable. The nightly scan would have to stay. Rejected: the owner asked for illegal shapes to be unwritable.
- **One enum for the whole state** (`status` folded with the ask and the hold into the seven names). Every status reader in the app (`ENROLLED_PARTICIPANT`, the roster, reservations, reconcile) would change for a fact that only the request path cares about, and the hold half would have to be undone again if claim-first is kept. Rejected as a much larger change for the same guarantee.
- **A trigger keeping the new column in step during the cutover**, to save a release. Rejected: dual writes are plain code a reviewer can read in the diff.
- **Wait for claim-first.** Its keep decision hasn't been made, and the request column is needed either way. If keep lands first, this design's second constraint is never written.

## Provenance

- `docs/in-design/CLAIM_FIRST_PROGRAM_SEATS.md`: steps 5b, 6 and 8 touch the same columns.
- PRs #2927 (refusing a hold-failed request), #3543 (a refused request can't be resent), #4204 (enrollment writes go through commands).
