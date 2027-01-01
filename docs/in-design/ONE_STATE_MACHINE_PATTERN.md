# One state-machine pattern

## Problem

The app tracks many records that move through fixed stages: a membership
application goes from intake to review to payment, a receipt from upload through
its checks to finance, an expense through its owner and capital approvals. Each
of these has a written-down list of stages and of the moves allowed between
them.

There are two ways of writing that list down in the codebase, and they protect
the records very differently. The membership and program records use a way that
makes it hard to move a record by a step the list does not allow: the list is
checked when the code is built, when the tests run and when the move is saved,
and a diagram of it is regenerated and compared on every change. The finance and
inventory records use a way where the list is consulted only when the code
chooses to ask. Code that doesn't ask can save any stage, including one the list
has no name for, and the database accepts it.

Nothing is broken today. Behaviour replays of every finance and inventory machine
and of the receipt services, run against a real database, matched the code in
every case. Reading the code showed the gaps instead: a sweep that moves stalled
receipts by a step the receipt list does not contain, an expense step that
accepted an illegal move without complaint, a machine nothing used, and update
functions that could write any stage and that nothing calls yet. Each was found
by reading; none would have been found by a test, because nothing was checking.
The next one will be found the same way, or in production.

## Objective

Every record with written-down stages is moved by one shared engine, so that:

- a move the list does not allow is refused when it is saved, whichever code
  makes it;
- writing a stage any other way fails to compile, or fails a test that scans for
  it;
- the database refuses a stage value the list does not name;
- the list's diagram is generated from the code and kept current by a test;
- there is one pattern for a contributor to learn, and no second dependency that
  provides it.

## Executive summary

**What changes.** The app's lifecycle engine moves out of the app into a shared
package that works with any of the app's database clients. The finance and
inventory machines move onto it one at a time, receipt first, then expense and
workflow-mapping, then the catalog and inventory machines, then disbursement.
Each migration gives its machine's stage column a database constraint, a
generated diagram, and writes that only the engine can make. When the last one
moves, the state-machine dependency the packages use today is removed.

**What doesn't change.** No machine gains or loses a stage or a move except where
the code already makes a move its machine leaves out; those few become declared
moves, named below, so the diagram shows what the code does. No page, route or
email changes. The membership and program machines keep working as they do; two
of them move further onto the engine along the way.

**What it costs.** One extraction of the engine (its types are the hard part),
then for each machine one or two pull requests of mechanical change plus one
migration. Receipt costs the most, because its intake checks pick among five
destinations and need the routing design below. The gaps listed above stay open
until their machine migrates, rather than each getting its own patch.

**The alternative.** Keep the current state-machine dependency and add the
lifecycle guard rails around it: diagrams generated from its definitions, a scan
for stage writes, database constraints. It is cheaper and carries no behaviour
risk, but its write protection is a text scan rather than a compile error, and it
leaves two patterns. The section after the design compares them.

---

## The two families today

### Lifecycle machines (the app)

Four machines are written down in `checkin-app`, each with its legal states and a
transition table. They do not all run on the engine, and the difference matters
for what "finish sealing" means below.

| Machine | Column | How a move is written | Sealed |
|---|---|---|---|
| Household status | `OrgMembership.status` | `apply` (the engine) | yes, by the sealed client |
| Enrollment | `ProgramParticipant.status` + four flag columns | declared compare-and-set writes (`ENROLLMENT_WRITES`), checked against guards | no; raw-write scan |
| Membership process | `OrgMembershipProcess.status` + four date columns | compare-and-set on `fromWhere(...)` | no; raw-write scan |
| Program sale | none: `classify` reads `phase`, `enrollmentStatus` and two dates | two pinned writers | no; raw-write scan |

`apply` in `src/lib/lifecycle/machine.ts` reads the row, refuses unless it sits in
one of the event's source states, writes the destination as a compare-and-set,
writes the audit row and runs any on-enter hook, all in one transaction. A row
already at the destination is a successful no-op that writes nothing. The same
file holds a step-machine engine (`defineStepMachine`, `applySteps`, `createAs`,
`remove`) for a machine whose state spans several columns. It is tested but no
machine uses it yet.

The guard rails around the four:

- **Generated artifacts with a drift test.** `machineSpecs.ts` lists all four;
  `artifacts.ts` renders a state diagram, a coverage matrix and a reachability
  report for each into `docs/generated/lifecycle/`, and `artifactsDrift.test.ts`
  fails when the checked-in files differ from a fresh render.
- **Enum parity.** Enrollment, membership process and household status keep a
  local union of their states in step with the Prisma enum (`Expect<Equal<…>>` at
  compile time, `assertEnumParity` in tests). `defineMachine` goes further: a
  machine whose `states` leave out an enum value does not compile. Program sale
  has no status enum.
- **Raw-write scan.** `noRawStatusWrites.test.ts` counts every Prisma write that
  sets a machine column outside a declared helper, per file, against an exact
  allowlist, and catches raw SQL updates of `OrgMembership`.
- **Guard ↔ transition parity.** `guardFromStateParity.test.ts` holds each
  compare-and-set guard's from-states to the transition table, for the membership
  process and for enrollment.
- **Sealed client.** The app's database client is typed so that setting a
  governed column through any model method is a compile error. The registry,
  `Governed` in `sealed.ts`, names one model today: `OrgMembership`.

### Workflow machines (the packages)

Ten machines live in the finance and inventory packages, each defined with the
`xstate` library: receipt, expense, disbursement, workflow-mapping, the four
global-catalog machines (provisional proposal, item-reference proposal, conflict
resolution, conversion challenge), and local-inventory's provisional item and
merge conflict. An eleventh, local-inventory's received-org-event machine, has no
caller and is being deleted in an open pull request (#4237).

How they are used:

- **As a transition table with guards, and nothing more.** No machine uses
  actions, context assignment, `invoke`, delayed transitions or spawned actors.
  Guards read a context object the caller builds fresh for each question.
- **One lookup, one actor.** `makeWorkflowInvariants` in `@checkin/workflows`
  answers "where does this event land?" by creating an actor from a resolved
  snapshot, starting it, sending the event and stopping it. Workflow-mapping does
  the same in its own helper. Disbursement keeps a long-lived snapshot instead
  (below).
- **Enforced only when asked.** A service calls `assertLegalTransition` or
  `resolveNextState` before it writes. Nothing makes it ask, and the write itself
  is an ordinary Prisma update of a `String` column.
- **No database protection.** When this was written, every stage column was a free
  `String` with a default. No package schema declared an enum for one, and no
  migration added a `CHECK` on one. The catalog and inventory status columns have
  since become enums (section 5). (Receipt already uses `CHECK` for other columns, such as
  rotation and pair-decision kind, so the pattern exists in a package chain.)
- **Each package owns its client and database.** Each has its own
  `schema.prisma`, its own generated client and its own migration chain; the
  deploy's migrate task runs every package's chain before the app's, and all of
  them before the rolling deploy starts.

Disbursement differs from the rest. It stores its state in a
`DisbursementSnapshot` row with a JSON context and a version number, advances by
an optimistic compare-and-set on that version, may take two moves in one cycle
(into `processing`, then to `completed` or `on_hold` from the account
determination), and deletes the snapshot when it completes, leaving an event row
as proof. Of its four states only `on_hold` is ever saved, so a payout waiting for
owners and a completed one have no snapshot row. An advisory lock, not the
version, is what keeps two cycles on one disbursement apart. Step 5 gives every
payout a saved status.

### What the code reading found

All in the workflow family. The behaviour replays agreed with the code in every
case; these are places where nothing would notice if the code changed.

| Finding | Where | Status |
|---|---|---|
| Receipt sweeps write stages without asking the machine. One move (`auto_upload` → `ocr_failed`) is a legal edge; the other (`uploaded` → `flow_error`) is not in the machine at all. | `sweepInterruptedOcr`, `sweepStuckUploaded` in `receipt/src/services/catchUp.ts` | open; held for receipt's migration |
| The receipt intake flow writes `flow_error` when its checks throw. The machine has a `flow_error` state with edges out, but no edge into it. | `runFullFlow` in `receipt/src/lib/receipt-flow.ts` | open; held for receipt's migration |
| Workflow-mapping settles a push without asking the machine. Its moves (`applying` → `resolved` or `apply_failed`) are legal edges, guarded by a compare-and-set on the claim. | `settleIfApplying` in `workflow-mapping/src/lib/apply-receipt.ts` | closed by step 3 |
| An expense move the machine refuses was written anyway: `resolveNextState` returns the current state for an unhandled event, and the writer saved it and logged an audit row. | `advanceWorkflowInTx` in `expense/src/lib/workflow-engine.ts` | fix open (#4236) |
| A machine nothing used. | received-org-event, local-inventory | deletion open (#4237) |
| Repository writers that take any update, stage included, and have no callers. | `updateReferenceConflict` (item-reference repository), `update` (conversion-challenge repository), global-catalog | closed by #4240 |
| No stage column has a database constraint. | every package schema | open; each migration adds one. A catalog conflict has no stage column to constrain (section 3, step 4) |

---

## Design

### 1. A shared engine package

Move `machine.ts`, `sealed.ts`, `transitions.ts`, `artifacts.ts`, `enumParity.ts`
and `stateSet.ts` into a new package, `@checkin/lifecycle`, and have the app
import it. The engine's behaviour stays exactly as it is; what changes is what it
is generic over.

Today the engine is bound to the app in four places, and each needs a parameter:

1. **The client's types.** `sealed.ts` and `machine.ts` read model names, scalars
   and write arguments from the app's `Prisma.TypeMap`. Each package's generated
   client exports its own `Prisma.TypeMap` with the same shape, so the types take
   it as a parameter: `Machine<TM, N, S, E>`, `SealedClientOf<TM, Client, G, X>`.
   The app instantiates them once with its own map and re-exports, so no app
   caller changes.
2. **The row key.** `apply` takes `id: number`. Receipt and expense key on string
   ids, the catalog and workflow-mapping on integers, disbursement on a compound
   key. The step-machine engine already takes a `key` column list and a `KeyOf`
   value; `apply` adopts the same in step 1, not step 0, because changing its
   `id` argument changes every app caller of `apply`. [Decision — owner]
3. **Tenant scope.** Package tables carry `orgId`, and every read and write
   filters on it. A machine declares a `scope` column, and the engine adds it to
   each read and compare-and-set so a move cannot reach another organisation's
   row. It is added in step 1, with receipt as its first user. [Decision — owner]
   Disbursement's key already contains `orgId`, so its machine declares no scope.
   The global catalog is the exception: a catalog manager reviews every
   organisation's proposals, so its services find a row by id alone and its
   machines declare no scope.
4. **The audit row.** The engine calls the app's `recordAudit`. Each package has
   its own audit table and shape (`receipt_audit_log`, `expense_audit_log`,
   workflow-mapping's audit events, catalog's `recordTransition`, disbursement's
   events). A machine declares an `audit(tx, move)` writer; the engine calls it
   inside the move's transaction with the row's key, the state left and entered,
   the event, the actor and the caller's extra fields. The app's machines bind
   `recordAudit`.

The package imports Prisma as types only, as the engine does now, so a machine
definition stays importable from pages and from the artifact generator. The one
cast that reaches a delegate by model name (`withTable`) stays the engine's only
exit from the sealed types.

The sealed client then works per package: each package's `db` export is typed as
`SealedClientOf<ItsTypeMap, …, ItsGoverned, ItsRemoved>`, and a package lists its
own governed columns.

### 2. Guarded routing

Most workflow moves are one event with one destination, which `apply` already
handles. Receipt's `RUN_PIPELINE` is not: from `uploaded` or `flow_error` it goes
to one of five places, chosen by guards checked in order:

| Order | Guard | Destination |
|---|---|---|
| 1 | details missing | `submitter_review` |
| 2 | duplicate | `duplicate_flagged` |
| 3 | math invalid | `validation_failed` |
| 4 | needs submitter review | `submitter_review` |
| 5 | needs financial review | `financial_review` |
| last | none (fallback) | `receipt_finalized` |

Expense has three such choices of its own (owners resolved, rejected or capital,
capital items). Conflict resolution and provisional proposal each have a guard,
but neither picks between destinations from facts, so neither has a router. A
conflict's `RESOLVE` carries the reviewer's answer, which names its destination:
each answer is its own event. A provisional proposal's guard asks for a category
and a subcategory before the one move to `approved`: it is a precondition, and
stays in the approve command.

The design separates choosing from moving. **A router is a pure function from
facts to an event name; `apply` then moves the row by that event.** The router is
declared as data next to the machine, so the artifacts can render it:

```ts
// receipt.machine.ts
export const receiptMachine = defineMachine<ReceiptTM>()({
  model: "ReceiptDetail",
  key: ["id"],
  scope: "orgId",
  states: RECEIPT_STATES,
  create: { to: "uploaded", actor: "system" },
  events: {
    routeToSubmitter: { from: ["uploaded", "flow_error"], to: "submitter_review", actor: "system" },
    flagDuplicate:    { from: ["uploaded", "flow_error"], to: "duplicate_flagged", actor: "system" },
    failValidation:   { from: ["uploaded", "flow_error"], to: "validation_failed", actor: "system" },
    routeToFinance:   { from: ["uploaded", "flow_error"], to: "financial_review", actor: "system" },
    finalize:         { from: ["uploaded", "flow_error"], to: "receipt_finalized", actor: "system" },
    failFlow:         { from: ["uploaded"], to: "flow_error", actor: "system" },
    // … the single-destination events: OCR, review, discard, reject
  },
  audit: writeReceiptAudit,
});

// receipt.routing.ts
export const runPipeline = defineRouter(receiptMachine, {
  name: "RUN_PIPELINE",
  from: ["uploaded", "flow_error"],
  routes: [
    { when: "detailsMissing",       event: "routeToSubmitter" },
    { when: "isDuplicate",          event: "flagDuplicate" },
    { when: "mathInvalid",          event: "failValidation" },
    { when: "needsSubmitterReview", event: "routeToSubmitter" },
    { when: "needsFinancialReview", event: "routeToFinance" },
    {                               event: "finalize" },
  ],
  guards: receiptGuards, // the same pure predicates over ReceiptMachineContext as today
});

// receipt-flow.ts
const event = route(runPipeline, row.state, context);   // pure; no database
const moved = await apply(tx, receiptMachine, { id }, event, { actor, with: detail, audit: { reason } });
```

`defineRouter` checks at definition time, and a unit test checks again, that
every route's event has every router source state among its own `from`, and that
the last route has no guard, so `route` is total over its source states. `route`
returns an event name and never touches the database. `apply` does what it does
for any event: refuses a row that moved since it was read, writes the
destination, writes the audit row.

Routing is data, so the artifacts render it, as a chain of choice points. Mermaid
state diagrams have a choice pseudo-state (`<<choice>>`), drawn as a diamond and
never stored. The generator gives each route one, in order, with the guard on one
branch and the next choice on the other:

```mermaid
stateDiagram-v2
    state c_details <<choice>>
    state c_duplicate <<choice>>
    state c_math <<choice>>
    state c_submitter <<choice>>
    state c_finance <<choice>>
    uploaded --> c_details: RUN_PIPELINE
    flow_error --> c_details: RUN_PIPELINE
    c_details --> submitter_review: [detailsMissing] routeToSubmitter
    c_details --> c_duplicate: [else]
    c_duplicate --> duplicate_flagged: [isDuplicate] flagDuplicate
    c_duplicate --> c_math: [else]
    c_math --> validation_failed: [mathInvalid] failValidation
    c_math --> c_submitter: [else]
    c_submitter --> submitter_review: [needsSubmitterReview] routeToSubmitter
    c_submitter --> c_finance: [else]
    c_finance --> financial_review: [needsFinancialReview] routeToFinance
    c_finance --> receipt_finalized: [else] finalize
```

Each check, and the order they run in, is a box on the diagram, as it would be
if each were a stored state; the database, the stage constraint and the sweeps
see only the states a row can rest in. The coverage matrix gains one column per
router. The reviewer of a change to the receipt checks sees the order of the
guards change in a generated file.

The rule this follows, for every machine: **a state is stored only when a row
can wait in it**, for a person or for something outside the app. Receipt's
reading already follows it: reading takes time, so `ocr_queued` and
`auto_upload` are stored states. A decision made in one step is a choice point.
Expense's three routed choices are drawn the same way.

Two consequences of the engine's semantics need handling in receipt:

- **A self-loop writes nothing.** Today a flow that fails while the receipt is
  already in `flow_error` rewrites `flow_error` and logs a `pipeline_failed`
  audit row. `apply` treats a source equal to its destination as a no-op that
  writes no audit row, which is why `failFlow` above leaves only from `uploaded`.
  The flow keeps logging its failure row itself, through the receipt audit
  writer, when the row is already in `flow_error`. The replays check that the
  audit trail is unchanged.
- **Finalize does more than move.** `finalizeReceipt` delivers the receipt
  onward. It moves by `finalize` inside its own transaction and keeps its
  delivery steps around that, as it does now.

The router replaces `makeWorkflowInvariants`. Asking where an event lands becomes
a function call over a table, with no actor created or stopped.

#### Considered: a stored state per check

Routing could be avoided altogether by giving each check its own state:
`uploaded` → `details_complete` → `not_duplicate` → `math_valid` → … →
`receipt_finalized`, each step one guard with one pass destination and one fail
destination. Every event would then have a single destination, and `apply`
would need no router.

It was rejected because each new state is either invisible or real, and neither
helps:

- **Invisible.** Run all the steps in one transaction and no other reader ever
  sees `details_complete`. It is a state on paper only; it proves nothing a
  function would not, and it still has to be listed in the stage constraint.
- **Real.** Commit each step on its own and a crash between steps leaves a
  receipt resting in `math_valid`. Each such state then needs a stuck-row sweep,
  a label and a queue. Receipt has one such sweep today, for `uploaded`, and it
  is the writer that makes a move the machine leaves out; five more states
  repeat that risk five times.
- **Re-entry gets harder.** Every review state returns to `uploaded`, and all the
  checks run again, so an edited receipt is checked for duplicates again. A chain
  forces a choice of where an approval lands. Back at the start gains nothing;
  partway along is a behaviour change, which the before-and-after replays exist
  to rule out.
- **The machine grows** from 12 states to about 17, against the convention that
  a simple machine beats a complete one nobody can read.
- **It is no easier to verify.** The routing is a priority list over nine
  flags, which the exhaustive test in step 1 covers completely (512 combinations
  per source state). A chain of states holds the same information spread over
  more states, and gives a model checker more to explore.

The choice-point diagram above gives the reader the same view of each check
without storing any of them.

### 3. Migration order, and each step's safety check

Each step is one machine, merged and in production before the next starts. Each
ends with the same four things: the machine on the shared engine, a constraint on
its stage column, its generated artifacts under the drift test, and its writes
sealed or scanned. The shared check for every step is the behaviour replays of
the machine and its services, run before the change and after it; zero
divergence is the evidence that behaviour is preserved.

The replays stay outside the repo. The migration's coordinator, kept for the
whole migration, runs them and gates the work on them: a PR whose safety rests
on a replay proof is not started until the coordinator has run the replays and
recorded zero divergence for the step it builds on.

| Step | Machine(s) | Why here | Safety check beyond the replays |
|---|---|---|---|
| 0 | Engine extraction: the client's types and the audit writer (section 1, items 1 and 4) | Everything else depends on it. | The app's whole lifecycle suite passes unchanged against the moved engine, `sealed.test.ts` and its compile-error cases included; no app caller changes. The same compile-error cases run against one package's client, to show the seal holds over a second `TypeMap`. |
| 1 | Receipt, with the engine's row key and tenant scope (section 1, items 2 and 3) | The hardest case (routing, sweeps, the `flow_error` writes) and the strongest regression net: its services were replayed against Postgres, not only the machine. Doing it first proves the routing design where it is hardest. Its string key and `orgId` scope are the first users of the row key and the scope. | An exhaustive equivalence test: for every source state and every combination of the nine context flags (512 per state), `route` + the event's destination equals the old machine's `resolveNextState`. Committed, run once against both, then the old machine is deleted. |
| 2 | Expense | Three routed choices, and the illegal-move gap (#4236) is the case `apply` refuses by construction. | The same exhaustive equivalence test over its context flags. |
| 3 | Workflow-mapping | Small. `settleIfApplying` has two callers that move the receipt, to `resolved` and to `apply_failed`; each becomes `apply` with `where: { applyClaimedAt }`, which is the same compare-and-set. Its other use records a failure that leaves the receipt `applying`, so that stays an ordinary write. A retry from `applying` goes back to `applying`, for which the engine writes nothing, so `retryApply` keeps its own conditional write and audit row for it. Intake creates a receipt in `pending_review` or `applying`, so the machine declares two start states. | Claim-race tests already in the package pass unchanged. |
| 4 | Global catalog (4) and local inventory (2) | Single-destination events, with no router; mostly mechanical. The status columns are already enums, so the step has no migration. Conflict resolution has no status column: a conflict is open until `resolvedAt` is set, and `resolution`, a `String`, then names the answer. It is a step machine over those two columns, the first in a package, and the step engine takes a model with no status column and a mapped table name for it. Superseding a part's other proposals was one bulk update; it is now one `apply` per proposal. The two uncalled repository writers are deleted, and the sealed client keeps them deleted. | Per-machine transition tests, rewritten against the transition table. |
| 5 | Disbursement | Last, because it already had the guarantees in hand-written form. Its state is one column, so it is an ordinary machine, not a step machine: every payout has one status row, created `awaiting_ownership` by its first upload, moved to `on_hold` or `completed`, and never deleted (open question 3). `processing` is not stored: each trigger determines the accounts and a router picks the one move. A resubmit that lands on hold again stays put, for which the engine writes nothing, so the cycle bumps the row's version and writes that audit row itself. The status column becomes an enum in place, in the machine's own release, and the same migration fills in a row for every existing payout (section 5). | Its concurrency tests pass, with one change: the status row is there after completion where it was absent. A rollout test runs the previous release's SQL against the migrated table and hands payouts between the two releases. |
| 6 | Remove `xstate` | After the last machine moves. | `@checkin/workflows` and the `xstate` dependency are deleted; nothing imports them. |

Alongside these, and in any order, the two app machines not yet on the engine
move onto it: enrollment and the membership process each span several columns,
which is the case the step-machine engine was written for. Each joins `Governed`
(and, if its rows are deleted only by the machine, `Removed`), and its raw-write
allowlist rows go as its writes move. Program sale stays out: it is a derived
state, not a machine the engine moves (open question 4).

### 4. What each migration adds

For one machine, in order:

1. **The machine on the engine.** A `defineMachine` (or `defineStepMachine`)
   definition beside the old one; routers for any guarded choice; every writer
   moved onto `apply`, including the writers that skip the machine today. The
   receipt sweeps become declared events (`ocrInterrupted`, `auto_upload` →
   `ocr_failed`; `uploadStalled`, `uploaded` → `flow_error`), so the diagram shows
   them. The old xstate definition and its tests are deleted in the same change.
2. **A database constraint on the stage column**: a `CHECK` in the machine's own
   release, then an enum column over the next three (section 5). Workflow-mapping
   and disbursement convert their columns to enums in their own releases instead,
   and the catalog and inventory status columns already are enums.
3. **Generated artifacts.** The package's machines are rendered into
   `docs/generated/lifecycle/` by the shared renderer, and a drift test in the
   package's own Vitest suite compares them. The package's database tier, which
   already boots Postgres, gains a test that reads the constraint back from the
   database and compares it with the machine's states.
4. **Sealed writes.** The package's `db` is typed as its sealed client, with the
   machine's columns in its `Governed`. Raw SQL is still open, so a package scan in
   the style of `noRawStatusWrites.test.ts` covers `$executeRaw` on the
   package's governed tables. A test in each package checks that every column a
   machine moves is listed in the package's `Governed`, so a machine added
   without sealing its column fails.

### 5. Migrations and deploys

The deploy runs every migration, packages first, before the rolling deploy
starts, and old code keeps serving against the new schema for the drain window
(`docs/ops/DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md`). A constraint on a stage
column is safe only if the code still running can never violate it.

**A `CHECK` is safe in the same release as the machine's migration**, provided
three things hold:

- Every value the old code writes is one of the machine's states. The behaviour
  replays and the write inventory in step 1 of each migration establish this;
  the `flow_error` writes are the reason the receipt state list must include
  `flow_error`, which it does.
- The migration refuses to run if any row already holds a value off the list, in
  the style of the `VisitSource` contract migration: a `DO` block that raises,
  rather than a guess.
- It wraps in `BEGIN;` / `COMMIT;` like every new migration. The tables are small,
  so `ADD CONSTRAINT … CHECK` with its full scan under lock is acceptable; a large
  one would take `NOT VALID` and a later `VALIDATE CONSTRAINT`.

**Workflow-mapping converts its column in place from `String` to an enum, in one
release.** [Decision — owner] It has no second column, no `mirror` and no
`CHECK`: the enum is the constraint. The migration drops the default, runs
`ALTER COLUMN … TYPE "ReceivedReceiptState" USING "state"::"ReceivedReceiptState"`
and sets the default back, in one transaction. This is safe for three reasons:

- The old code's queries work against the converted column. Its client believes
  the column is text, but the driver adapter sends a string parameter without a
  type, so Postgres reads it as the enum. #4529 converted six expense status
  columns this way, with a test that runs the old client's inserts, filters,
  updates and groupings against them. Workflow-mapping has the same test for its
  own queries, the claim and settle writes included.
- Every state the old code writes is one of the enum's values.
- A row holding any other value makes the cast fail, and the transaction rolls
  back with the column unchanged.

The rewrite holds an exclusive lock on the table, which is acceptable at this
size. The decision covers workflow-mapping only: receipt and expense still finish
the four releases below.

**Disbursement converts its column in place too, and fills in the missing rows in
the same migration.** `on_hold` is the only value the old code ever saved, so the
cast cannot fail on its rows. The migration then inserts a `completed` row for each
payout with a `disbursement_events` row and an `awaiting_ownership` row for every
other payout with gifts. The conversion runs first: its lock waits out every cycle
in flight, so the two inserts see what each one committed. One release is safe,
because both releases take the same advisory lock and both read the
`disbursement_events` row, not the status, as proof of completion:

| During the drain | What happens |
|---|---|
| Old code meets an `awaiting_ownership` row | It resumes from that state, which is the one it assumes when there is no row. It holds the payout by updating the row, or completes it by deleting the row. |
| Old code meets a `completed` row | It checks `disbursement_events` first and stops there. |
| Old code completes a payout and deletes its row | New code finds the `disbursement_events` row and stops. The payout has no status row. |
| Old code uploads a payout and writes no row | New code creates the row at the payout's next owner assignment. |

The last two leave payouts without a status row after the drain. Nothing acts on
the gap, and the next release repeats the two inserts to close it. The `context`
column is written for the old code only, which parses it as JSON; it can drop in a
later minor release.

**The catalog and inventory status columns were converted in place before their
machines moved**, with the same old-client tests. #4521 converted the catalog's
item-reference proposal, conversion challenge and provisional item. #4530 converted
local-inventory's provisional item and merge conflict, and two columns no machine
moves: the received org event and the received inventory delta. Step 4
therefore adds no `CHECK`, no `mirror` and no migration. Catalog conflict
resolution has no status column, so its states are checked against the package's
own list of resolutions, and the database does not constrain `resolution`.

**Receipt and expense reach the enum by expand and contract.** The enum is worth
having: `defineMachine` checks a machine's states against its enum at compile
time, which is a stronger tie than a database-tier test reading a `CHECK` back.
Each takes four releases, with a new enum column beside the text one. The text
field is `@ignore`d one release before its column drops, as the receipt
package did when it dropped its duplicate columns: Prisma's default select names
every field not marked `@ignore`, so a field still in the client fails every
query once its column is gone. Each release is
safe whatever the client does with its parameters, because no release's code
ever touches a column whose type it does not know.

| Release | Migration | Code | Why the old code is safe |
|---|---|---|---|
| R1, the machine's migration | `CHECK` on the text column; add a nullable enum column; backfill it from the text column | The machine moves onto the engine and writes both columns; it reads the text column | The pre-migration code never sees the enum column. Rows it writes during the drain leave the enum column stale; R2 repairs them. |
| R2 | Backfill again where the two columns differ; set the enum column `NOT NULL` with its default | Reads the enum column everywhere: the machine's state column becomes the enum and its `mirror` the text one, so it still writes both. The Prisma fields keep their R1 names | R1 code writes both columns and reads the text one, which stays current. |
| R3 | Drop the text column's `NOT NULL` and default | Stops writing the text column: the machine drops its `mirror`, and the text field is marked `@ignore` and leaves `Governed`, so the client neither selects nor writes it. Expense also swaps the Prisma names: `state` maps to the enum column `stage`, and the text field becomes `stateText`. Its responses send the `Expense` model itself, and `@ignore` takes a field out of the generated classifications, so ignoring a field named `state` would strip `state` from every expense response. Prisma accepts the swap only with the enum field declared first | R2 code reads the enum column, which R3 code keeps current; a null in the text column passes its `CHECK`. |
| R4 | Drop the text column, and its `CHECK` with it | Removes the `@ignore`d text field; the enum field may then take the text field's name, mapped to the enum column | R3 code ignores the field, so no query it sends names the text column. |

Writing both columns, in R1 and R2, is a temporary engine option: a machine
declares a `mirror` column, and the engine writes the destination state to both
columns in the same statement. Both columns are in the package's `Governed`
until R3. The option goes once the last machine has finished R3.

The four steps run alongside other work, and machines overlap: one machine's R2
can ship in the same release as the next machine's R1. Each later step's PR
stays in draft until the earlier step has reached prod, as `AGENTS.md` requires
for ordered releases.

This also answers the convention that an invariant is encoded once
(`docs/conventions.md`, "A state machine names the move; the database enforces
it"). An enum is the single definition, and the machine is checked against it
by the compiler. The `CHECK` is a second, hand-written copy of the state list
between R1 and R4, which is why it comes with a database-tier test comparing the
two until the text column goes.

No change here touches the security boundary: the stage columns keep their
`@sensitivity` tiers, and a column's type change is not a re-tier.

### 6. Hold the piecemeal patches

The receipt sweeps, the receipt `flow_error` writes and workflow-mapping's settle
are each fixable today by adding a call to the machine before the write. This
design holds those patches until their machine migrates, for three reasons. The
patch adds code that the migration deletes weeks later. A patch to the receipt
sweep has to add an edge to the xstate machine, which then has to be carried
through the equivalence test. And none of the gaps is causing harm: the replays
show the writers land rows in states the rest of the code handles.

The two open fixes, #4236 and #4237, stand. They were already written, and both
make the migration smaller.

---

## Alternative: keep xstate and add the guard rails

The other path keeps the package machines as they are and builds the lifecycle
guard rails around them.

What it would take:

- **Generated artifacts with a drift test.** The xstate configuration is plain
  data (`machine.config.states[state].on`), which `@checkin/workflows` already
  reads for `isLegalTransition`. A short converter turns it into the
  `Transition[]` the shared renderer takes, guards included as edge labels. This
  is cheap and gives the reviewer the same diagram.
- **A write scan over package stage columns.** A test per package, in the style
  of `noRawStatusWrites.test.ts`, counting writes that set the stage column
  outside one declared writer, against an exact allowlist.
- **A shared writer.** One function per package that asks the machine, writes
  the compare-and-set and logs the audit row, which the scan forces every writer
  through. This is `apply` rebuilt around xstate.
- **`CHECK` constraints**, with the same deploy argument as section 5, and a
  database-tier test comparing each with its machine's states.

The trade-off:

| | Converge on the engine | Keep xstate with guard rails |
|---|---|---|
| Cost | Engine extraction (the generic types are the hard part), then one or two PRs per machine | No extraction; a converter, a scan per package, a writer per package |
| Behaviour risk | Every writer moves; the replays and the equivalence tests are the evidence | Writers move onto the shared writer too, but the machines are untouched |
| Write protection | Compile error through the sealed client; scan for raw SQL only | Text scan only; a spread or a variable `data` beside a declared write is invisible to it, as the app's own scan notes about itself |
| Database protection | `CHECK` at once, then an enum over three more releases, compiler-checked against the machine | `CHECK` with a test; no compile-time tie |
| Routing | A pure router over a table; no runtime objects | An actor per lookup, as now |
| Patterns to learn | One | Two, with the same guard rails implemented twice |
| Dependency | `xstate` removed | `xstate` kept, for transition lookup only |

The alternative is a sound choice if the engine extraction proves harder than
its value; its guard rails would close every gap in the findings table except
the compile-time seal. Its cost is permanent: two definitions of a state machine,
two writers, two sets of tests guarding them, and a dependency kept for one of
its smallest features. The convergence costs more once and nothing after.

---

## Goals and non-goals

**Goals**

- One engine moves every record with written-down stages, in the app and the
  packages.
- Every stage column has a database constraint naming its legal values.
- Every machine has generated, drift-tested artifacts.
- Every stage write goes through the engine, enforced by the compiler where the
  sealed client reaches and by a scan where it does not. Two creates are the
  exception: local-inventory's merge conflict and the catalog's reference conflict
  are upserts, because a repeat of the same event or report must leave the existing
  row alone, and the engine's `create` would fail on it. Neither upsert names a
  stage column; a new row starts in the machine's start state through the column
  defaults. Every later move of both goes through the engine.
- `xstate` and `@checkin/workflows` are removed.

**Non-goals**

- Changing any machine's states or moves, beyond declaring the moves the code
  already makes (the receipt sweeps and `flow_error` writes).
- Moving the preconditions of a move into the machine. Who may act, and on what
  facts, stays in the command, as `docs/conventions.md` says.
- An off-diagram sweep for package machines like the app's lifecycle-reconcile
  cron. With a `CHECK` on every column and every write through the engine, a row
  off the diagram cannot be written; receipt's stuck-item queues already cover
  rows that are on it and waiting.
- Encoding transition legality in the database (a trigger checking from-state
  against to-state). The compare-and-set in `apply` is the enforcement, as for
  the app's machines.
- Program sale on the engine. It is a derived state (open question 4).
- Local-inventory's received-org-event `status`. With its unused machine deleted
  (#4237), it is an inbox marker (pending, processed, failed) that the event
  consumer sets directly; no machine describes it.

---

## Open questions

1. **Enum, or `CHECK` only?** [Decision — owner] The enum, with no trial on dev
   first, by the multi-release sequence in section 5. A change that takes several
   releases to reach prod is already normal here. Workflow-mapping, the
   catalog, inventory and disbursement are the exceptions: their columns are
   converted in place, in one release.
2. **Should the behaviour replays become a test tier in the repo?** [Decision —
   owner] No. They stay outside the repo; the migration's coordinator runs them
   before and after each step, and no PR that depends on a proof starts until
   the coordinator has run it (section 3). The exhaustive equivalence tests in
   steps 1 and 2 are committed regardless.
3. **Disbursement: on the engine, or keep its code and replace only the xstate
   lookup?** The second option would have kept a payout without a saved status
   while it waits for owners and after it completes, and its writes scanned rather
   than sealed.
   [Decision — owner] The full version: every payout has one status record from
   upload to completion, moved by the shared engine and sealed like the other
   machines. It needs neither the step-machine engine nor `remove`, because its
   state is one column and its row is kept.
4. **Program sale.** It has no status column, so the engine cannot move it.
   Leave it with its two pinned writers and the scan, or give it a stored state
   column so it can join? I recommend leaving it: its two writers are already
   pinned exactly by the scan.
   [Decision — owner] Leave it. Program sale is a derived state: `classify` names
   the combination of the program's phase, the board's open/closed switch and the
   off-sale date against today. `SALE_ENDED` arrives when a date passes, with no
   write, and the claim and stock rules already read the date. A stored column
   would disagree with them from midnight until the daily sweep. It keeps
   `classify`, its generated diagram and its two pinned writers, and gets no
   column, no engine and no sealing.
5. **Where do package artifacts live?** In `docs/generated/lifecycle/` beside the
   app's (one place to read every diagram; the drift test runs in each package),
   or in each package's own folder (the package stays self-contained)? I
   recommend the shared folder.
   [Decision — owner] In `docs/generated/lifecycle/`, beside the app's.
6. **Order of enrollment and membership process.** Move them onto the
   step-machine engine during the package migrations, as section 3 has it, or
   first, as a smaller proof of the step-machine engine before disbursement needs
   it?
   [Decision — owner] During the package migrations, in any order alongside
   them, as section 3 has it.
