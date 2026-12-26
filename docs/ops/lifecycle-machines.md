# Lifecycle machines — running and regenerating

Four machines are written down, each as one declarative definition with its
legal states and its transition table:

- **Enrollment** (`ProgramParticipant`: `status`, `inventoryHeldAt` and
  `feeHelpRequest`): a
  participant's place in a program, from no place through payment or a scholarship
  hold to active. Two `CHECK` constraints make every combination
  outside its named states unstorable. The retired columns `isPaymentPlanRequested`
  and `paymentPlanDeniedAt` are neither written nor part of the state. It is a step machine: each event is a sequence of
  compare-and-set steps, run in order by `applySteps` in
  `src/lib/lifecycle/machine.ts`, which locks the row first. A place is created by
  `createAs` and deleted by `remove`. The commands in
  `src/lib/programs/enrollmentCommands.ts` are the only callers. The sealed client
  makes a write of any of these five columns, or a delete of a row, anywhere else a
  compile error; raw SQL is left to the raw-SQL scan, as for household status.
- **Membership process** (`OrgMembershipProcess.status`): one application or
  renewal, from intake through review and payment to active or archived.
- **Household status** (`OrgMembership.status`): whether the household is a
  member — NONE, ACTIVE, REVOKED or DENIED. A membership process converging
  (paid and check cleared) makes it ACTIVE, and the Board can reactivate a REVOKED
  household for a year it already completed that way. Denying closes the household's
  unpaid applications in the same act; a paid one stays open until its refund
  is recorded, which closes it. The same act closes, unjudged, each waiting
  check review of its people, or requested for it and naming nobody yet,
  that no reviewer has rejected; a review carrying a rejection stays, since a check result follows
  the person. DENIED's one exit is the board's restore to NONE, which reopens
  nothing and is refused while a refund is owed.
  Its five events (`converge`, `reactivate`, `revoke`, `deny`, `restore`) are declared once
  and applied by the shared engine (`apply` in `src/lib/lifecycle/machine.ts`).
  The app's sealed database client makes a status write through a model method
  anywhere else a compile error. Raw SQL through `$executeRaw` still compiles;
  the raw-SQL scan in `noRawStatusWrites.test.ts` catches an `UPDATE` of the
  table instead.
- **Program sale** (`Program.phase`, `enrollmentStatus` and the start, off-sale and
  sale-ended dates): a program's time on sale — NOT_ON_SALE, ON_SALE,
  SALE_ENDED, then FINISHED. `classify` reads those columns: phase FINISHED
  gives FINISHED, a set sale-ended date, or an off-sale date (else the start
  date) on or before today, gives SALE_ENDED, and otherwise `enrollmentStatus`
  OPEN gives ON_SALE and CLOSED gives NOT_ON_SALE. The state has no column of
  its own.

Enrollment and the membership process also name the query filter for each state
set. The membership process has a `validate()` that flags rows sitting off the diagram.

**Not modelled: the grace layer (backlog M1).** Household status has no GRACE or
INACTIVE state and nothing moves an ACTIVE household on when its year runs out
unpaid. Lapse is a manual board revoke until M1 is designed. The membership
process ends at ACTIVE or ARCHIVED and does not cover it either.

The discipline those machines are built on is in `docs/conventions.md`. This file is how you operate them.

## Where things are

Run everything below from `checkin-app/`.

| Thing | Path |
|---|---|
| Shared primitives (state sets, transitions, classify/validate, enum parity) | `src/lib/lifecycle/` |
| Enrollment machine | `src/lib/programs/enrollmentState.ts` |
| Membership process machine | `src/lib/membership/lifecycle.ts` |
| Household status machine | `src/lib/membership/householdStatus.ts` |
| Program sale machine | `src/lib/programs/saleState.ts` |
| Generated diagrams, coverage matrix, reachability | `docs/generated/lifecycle/` |
| Off-diagram sweep | `src/lib/lifecycleDrift.ts`, `src/app/api/cron/lifecycle-reconcile/` |

## Regenerating the artifacts

The files under `docs/generated/lifecycle/` are machine-derived. **Never hand-edit
them.** After changing any machine's transitions, states, or the metadata the
artifacts render, regenerate and commit the result in the same change:

```bash
npm run generate:lifecycle-artifacts
```

The drift test regenerates in memory and compares byte-for-byte, so a stale
checked-in artifact fails CI. If the generator's own output format changes, this
is also the step that updates every artifact at once.

## Reading a red lifecycle test

Eight guards cover this area, and each fails for a different reason:

- **Artifacts drift** — a machine changed and the generated files were not
  regenerated. Run the command above.
- **Guard ↔ transitions parity** — an application compare-and-set guard's from-state
  no longer matches the transition table. The guard takes its from-state from the table;
  reconcile them rather than editing one side.
- **Enrollment guards** (`enrollmentGuards.integration.test.ts`) — an `ENROLLMENT`
  event, run on Postgres over every row shape, takes a state its `from` does not
  name or lands a row somewhere else; or a filter takes different rows on Postgres
  than the in-memory admission check (`checkAdmission`, run in
  `enrollmentState.test.ts`) says. Decide which is right; a row it lands off the
  diagram is a real bug.
- **Status-literal allowlist** — new code hand-codes a set of statuses instead of
  consuming a state set's query filter. Consume the definition, or add an
  allowlist entry with a justification.
- **State-space safety** — the bounded state space is enumerated exhaustively and
  `classify` disagreed somewhere in it with `validate` (membership) or with the state
  sets and the transition graph (enrollment). One of the two is wrong.
- **Sealed client** (`sealed.test.ts`, under tsc) — the machine registries changed,
  or a direct write of a sealed column stopped failing to compile.
- **Enum parity** — a status was added to or removed from the Prisma enum without
  the machine's local union following.
- **No raw status writes** — code writes a machine column on `OrgMembershipProcess`
  or `Program` (`phase`, `enrollmentStatus`, `offSaleAt`, `saleEndedAt`) outside a
  declared helper, flag-only writes included, or raw SQL updates `ProgramParticipant`,
  `OrgMembership` or one of those two, or an allowlisted file's write count changed. Route the write
  through the machine's helper, or drop the allowlist row once its file has moved
  onto it.

## Off-diagram rows in production

A cron sweep scans the membership processes with their own `validate()`.
Enrollment has no sweep: its `CHECK` constraints refuse an off-diagram row.
Household status has none either: every status is a legal resting state. The
sweep repairs the membership track columns below.
Everything else is reported to the sysadmin and board channel, and shows up in System Status
under **Lifecycle**, for a person to resolve. Nothing ambiguous is changed automatically.

The same sweep compares each membership process row's track columns (submitted,
refund owed, household check, blocked, closed and its reason, activated, payment
reversed) with what today's columns say they should be, and its derived status
with its stored one. Each finding has a class in `src/lib/lifecycleDriftClasses.ts`
with a tier:

| Tier | Problems and nightly email | System Status |
|---|---|---|
| `invariant`, `gate` | yes, with a line saying what the Board does | yes, counted |
| `accepted`, `known`, `info` | no | yes, under its own heading, never counted |

`gate` findings are what the next status release waits on: it starts only after a
full release of clean runs. An application whose household changed in the last
15 minutes, or whose settle is stuck, is skipped and listed as `info` until the
next run.

It also compares each agreement and application with its `SigningRequest`, by
the mapping `copySigningToRequests` writes (`src/lib/membership/signingDrift.ts`),
and each application's `paidAt`, `refundOwedAt` and plan flags with its
`MembershipPayment` and `PaymentPlanRequest` rows (`src/lib/membership/paymentDrift.ts`).
These also list the rows the backfill could not fill in: refunds with no time,
payments with no year, manual payments of unknown kind, and orders on two rows.
A row with an audit row in the last 15 minutes is skipped the same way.

Before it scans, the sweep heals the track columns a write left out of step
(`src/lib/membership/trackHeal.ts`), so the scan lists only what is left:

- One owner per transaction: a household's applications together, under the lock
  order with the membership row first, then a person's rows, then any other row
  alone. Each re-reads its rows under the locks and heals only what the report still
  finds.
- The household check goes through its writer, `refreshCheckGates`. The other
  columns are set the way the expand release's backfill set them, filled where the
  report expects a value and cleared where it expects none. An activation time is
  only ever filled.
- A paid application whose order has an unresolved reversal problem and no ledger
  row gets its ledger row through `recordReversal`, outside the household's
  transaction, since it takes its own locks.
- Every write has an audit row from `cron:lifecycle-reconcile`, and the run's
  summary counts heals by class (`trackHealed`). The sweep's own audit rows do not
  make an application count as in flight.
- An `accepted`, `known` or `info` row only has its missing columns filled; its
  household's check is left alone while one of them disagrees on it. A row in flight
  is not touched. The Board's classes (a legacy step, an agreement signed with no
  time, the owner rule, a step no track explains) are never healed.
- A heal that throws is logged, listed on Problems as `track-heal-failed`, and the
  sweep moves on.

This is distinct from the store reconciliation cron, which recovers rows that are
*on* the diagram but stuck at a checkpoint because a webhook never arrived.
