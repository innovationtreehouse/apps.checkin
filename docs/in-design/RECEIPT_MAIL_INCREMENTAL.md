# Receipt mail: incremental intake from Gmail's history

## Problem

People send receipts to a shared mailbox, and once a day the app reads that mailbox
and turns each email into receipts. The app may only read the mailbox: it can't mark
an email as done, so it can't tell from the mailbox which emails it has already
taken. Instead it asks for every email of the last 30 days, every day, and checks
each one against its own record of emails already taken.

That works while the mailbox is quiet, and goes wrong in two ways when it isn't:

- **A big batch never catches up cleanly.** A day's run has 30 seconds to take mail
  in. When 400 receipts arrive at once (a year's backlog forwarded in one go), each
  run takes what it can and leaves the rest, and each later run starts again from
  the whole 30-day list. The batch drains, but the emails still waiting get older
  every day and move toward the edge of the 30 days. Anything not taken by then is
  never seen again, and finance only gets told as it is about to go.
- **The same work is repeated every day.** Every run lists a month of mail and checks
  each email against the record, whether anything arrived or not.

## Objective

Each run reads only what changed in the mailbox since the last run, and resumes
exactly where the last run stopped. The mailbox stays read-only. A run that
can't resume cleanly, or that falls behind, says so on the System Status page and
in the daily problems email.

## Executive summary

- **Finance and submitters:** nothing changes in how mail is sent, held or
  acknowledged. A large batch drains run by run and doesn't age out after 30 days.
- **Sysadmins and the Board:** three conditions show on the System Status Problems
  list and in the daily problems email: a failed mail run (as today), the expired-history
  fallback being used, and a mail backlog that grows on two runs in a row.
- **Unchanged on purpose:** the read-only `gmail.readonly` grant, the
  message-ID ledger that prevents a second copy of any email, capture before
  processing, the per-run budgets, the lease, replay, and finance's ageing alert.
- **Cost:** two additive tables, one new kind of Gmail read (`users.history.list`,
  plus `users.getProfile` for the mailbox's current position), and a rewrite of
  the listing step of the mail run. No backfill and no manual step on deploy: the
  first run after deploy takes in mail exactly as today, then switches over.

## How Gmail's history works

Every change to a Gmail mailbox gets a **history ID**, a number that only grows. A
new email, a label added, a message read: each is a history record with its own ID.
`users.history.list` takes a `startHistoryId` and returns the records after it,
oldest first, in pages, together with the mailbox's current history ID. With
`historyTypes=messageAdded,labelRemoved`, a record lists the messages it added, and
the messages it took a label off, each with its ID and the labels the record carries. It is a read, allowed under `gmail.readonly`.

Gmail keeps history for a limited time, usually about a week and sometimes less. A
`startHistoryId` older than that gets a 404, and the caller must find its place
another way. That is the [fallback](#expired-history-fallback).

Two terms used below:

- **checkpoint**: the history ID this design stores, from which the next run reads.
- **ledger**: the rows that already record what was taken in. A message with a
  `ReceiptMailMessage` row is captured. A message whose `ReceiptMailItem` rows show it
  finished before capture existed is done. A message with a `ReceiptMailAtRisk` row
  is one a run could not take in and must retry.

## State

### One checkpoint per mailbox

A new table, `receipt_mail_checkpoint`, in the receipt library's database:

| Column | Type | Tier | Meaning |
|---|---|---|---|
| `orgId` | text | `internal` | The org |
| `mailboxAddress` | text | `pii` | The mailbox this checkpoint belongs to, lowercased |
| `historyId` | text | `internal` | The checkpoint: the last history record fully taken in, or the mailbox's position when a run drained the history |
| `updatedAt` | timestamp | `internal` | When `historyId` last moved |
| `backlog` | int, nullable | `internal` | Mail not yet taken in at the end of the last run: messages in the history after the checkpoint, plus messages waiting in the retry ledger; null when the run couldn't count the history |
| `backlogExact` | boolean | `internal` | False when the count stopped short and `backlog` is a lower bound |
| `priorBacklog` | int, nullable | `internal` | `backlog` as the run before the last one left it, so a run can tell whether the backlog grew twice in a row |

Primary key `(orgId, mailboxAddress)`. The key includes the address because a history
ID means nothing in another mailbox: if an environment is pointed at a new mailbox,
there is no row for it, and the first run there starts the way a first run does. The
address is an email, so it takes `pii` by the tier table in `SECURITY-POLICY.md`. No
route returns this table; the mail page and Problems list read only `backlog` and
`updatedAt` through the library's own functions.

`historyId` is text because Gmail sends history IDs as decimal strings of an unsigned
64-bit number. Code compares them as `BigInt`.

**Checkpoint vs. lease.** The mail lease (`ReceiptMailLease`) already lets one run
at a time read the mailbox, cron or finance's catch-up. The checkpoint is written only
under that lease, and every write is a compare-and-set on the `historyId` this run
last read or wrote: the stored value at the start, then each value it moved the
checkpoint to. If another writer has moved it since, the write is refused, so a run
that outlived its lease can't move it.

### Alerts

A new table, `receipt_mail_intake_alert`, one row per raised alert:

| Column | Type | Tier | Meaning |
|---|---|---|---|
| `id` | int | `internal` | |
| `orgId` | text | `internal` | |
| `kind` | text | `internal` | `history_expired` or `backlog_growing` |
| `raisedAt` | timestamp | `internal` | First run that raised it |
| `lastSeenAt` | timestamp | `internal` | Latest run that raised it again |
| `detail` | json | `internal` | Counts only: the backlog numbers, or the age of the expired checkpoint. Never message content or addresses |
| `dismissedAt` | timestamp, nullable | `internal` | When a person dismissed it |

At most one undismissed row per `(orgId, kind)`; raising the same kind again
updates `lastSeenAt` and `detail` instead of adding a row.

## The run

A mail run keeps today's order. Only its listing and capture step changes:

1. Retry deferred items (unchanged).
2. **Retry from the ledger**: [below](#retries).
3. **Read the history and capture** (new; replaces "list the last 30 days").
4. Process captured messages (unchanged).
5. End-of-run calls: ageing alert, acknowledgements, held-ceiling alert (unchanged),
   then record the backlog and raise or refresh the new alerts.

### Step 3: read the history

```
checkpoint = row for (org, mailbox)
if no row:                  run the windowed sweep, reason "first run"; stop
pages = history.list(startHistoryId = checkpoint, historyTypes = messageAdded, labelRemoved)
if Gmail answers 404, or 400 naming the start ID:
                            run the windowed sweep, reason "expired"; stop
for each record, oldest first:
    if out of time, or out of the raw-byte budget: stop, the checkpoint stays here
    for each message the record added, or took SPAM or TRASH off:
        skip it if its labels include SENT, DRAFT, SPAM or TRASH
        skip it if the ledger already has it (captured, finished, or waiting to retry)
        capture it: fetch raw, store the copy, insert its ReceiptMailMessage row
        if the capture fails: record it in ReceiptMailAtRisk
    checkpoint = this record's ID          (compare-and-set, once each message has its ledger row)
if every page was read and every record handled:
    checkpoint = the mailbox's current history ID, from the last page
```

The rules this follows:

- **The checkpoint moves only past a record whose every message has a committed
  ledger row.** That row is either the capture (`ReceiptMailMessage`), a skip because
  the ledger already had it, or a failure recorded for retry (`ReceiptMailAtRisk`).
  So a run that dies between fetching a message and recording it leaves the checkpoint
  before that record, and the next run reads the record again.
- **A run that stops on its time budget or the 100 MB raw budget saves its place and
  does not jump ahead.** The next run resumes after the last record it finished. A run
  stopped part-way through a record reads that record again next time, and the
  ledger skips the messages it already took.
- **Only a run that drains the history moves the checkpoint to the mailbox's current
  history ID.** That skips the records after the last one the run handled, such as a
  message being read, which hold nothing to take in.
- **Filtering matches today's query.** Today's query is `-in:sent -in:drafts`, and
  Gmail's search leaves out Spam and Trash by default. The history has no query, so
  the run skips a message whose record carries the `SENT`, `DRAFT`, `SPAM` or `TRASH`
  label. It doesn't filter on `INBOX`, as today's query doesn't: mail a filter
  archives on arrival still counts.
- **Mail moved out of Spam or Trash counts as mail arriving.** Gmail records the move
  as a label removed, not a message added, so the run also reads records that take
  `SPAM` or `TRASH` off a message, and treats that message as new mail. The same label
  filter applies to it, and the ledger skips it if it was already taken in. *Example:*
  a supplier's receipt lands in Spam on the 3rd, and finance moves it to the inbox on
  the 5th. The run on the 6th takes it in.
- **Gmail's own rules about where the history starts don't matter.** Whether the
  first record returned is the start ID itself or the one after it, the ledger skips
  anything already taken.

Listing the history is cheap: one call returns up to 500 records, with message IDs
and labels but no content. The time goes on fetching and storing each raw message,
as it does today.

### Example: a 400-message burst

The figure of 100 captures per daily run is chosen for illustration; the real rate
depends on message size and Gmail's speed inside the 30-second budget.

The checkpoint stands at `1000`. Overnight, someone forwards 400 old receipts. Gmail
writes a record for each, IDs `1001` to `1400`, mixed with records for messages
being read and labelled, so the mailbox's current ID is `1650`.

| Run | Reads from | Captures | Stops | Checkpoint after | Backlog after | New mail since last run |
|---|---|---|---|---|---|---|
| Day 1 | `1000` | 100 (records `1001`–`1100`) | time budget | `1100` | 300 | 400 |
| Day 2 | `1100` | 100 (`1101`–`1200`) | time budget | `1200` | 203 (3 new receipts arrived, `1700`–`1702`) | 3 |
| Day 3 | `1200` | 100 | time budget | `1300` | 103 | 0 |
| Day 4 | `1300` | 100 | time budget | `1400` | 3 | 0 |
| Day 5 | `1400` | 3 | drained | mailbox's current ID, e.g. `1760` | 0 | 0 |

No capture fails in this example, so the retry ledger adds nothing to the backlog.

Every message is captured within five days, each run starts where the last one
stopped, and no message comes near the 30-day edge. A finance catch-up run (10
minutes) on Day 1 would capture the whole burst in one go, from the same checkpoint.

Capture isn't the whole story. Processing still makes at most 10 new receipts per
daily run (50 per catch-up), from the stored copies, which are kept for 90 days in
prod. That pace is unchanged by this design. Messages captured and waiting more than
25 hours already show as "mail message" items on the Problems list.

None of these runs raises the backlog alert: the backlog grows once, on Day 1, and shrinks after. It takes two increases in a row to alert.

### Counting the backlog

The backlog is mail not yet taken in, in two parts:

- **History not yet read.** After a run stops early, it goes on reading history pages
  (no fetches) within its end-of-run time and counts the messages that pass the label
  filter and aren't in the ledger. If the end-of-run time runs out first, this part is
  what it counted so far and `backlogExact` is false. A run that drained the history
  counts 0.
- **The retry ledger.** `ReceiptMailAtRisk` rows still being retried: not given up for a
  404 or the 30-day bound.

`backlog` is their sum. A run that couldn't read the history at all writes null and
leaves the previous figure in place for comparison. *Example:* a fallback sweep reaches
100 of 400 messages and leaves 300 at-risk rows. The checkpoint is set to `H` and no
history is waiting, but the backlog is 300.

The count also feeds the run summary the mail page shows: the summary's `unread`
includes it, so "more waiting" and finance's catch-up button keep working as they do
today.

## Retries

The history reports each message once. A message that a run failed to capture, or
that later needs reading again, is retried from the ledger, never by reading the
history again:

| Waiting in | Why | Retried by |
|---|---|---|
| `ReceiptMailAtRisk` | Capture failed: Gmail, the file store or the database errored, or a call ran past its deadline | **Step 2 (new):** fetch it by ID, oldest first, under the same budgets as capture; captured, its at-risk row is deleted as today |
| `ReceiptMailMessage` with no `processedAt` | Processing failed or was put off by a cap | Step 4, unchanged |
| `ReceiptMailItem` with status `deferred` | Sender over their daily limit | Step 1, unchanged |

Today an at-risk message is retried because the 30-day listing shows it again, and
retrying ends when the listing stops showing it: the message left the window or the
mailbox. Its row is deleted once it has been alerted and is no longer listed. This
design keeps that bound, with the listing replaced by its two causes:

- **Gmail answers 404 for the message** (deleted from the mailbox). The row is no longer
  retried. Once alerted, it is deleted.
- **The message is older than the 30-day window.** The row is no longer retried. Once
  alerted, it is deleted.

Finance's ageing alert (`mailAgingOut`) keeps its trigger: an at-risk message
received before the window's last day, or of unknown age. Its text and audience
don't change.

## Expired-history fallback

When the stored checkpoint is too old (Gmail answers 404, or 400 naming the start
ID), the run does one **windowed sweep**, exactly today's step:

1. Read the mailbox's current history ID (`users.getProfile`) and hold it as `H`.
2. List `newer_than:30d -in:sent -in:drafts`, and capture each listed message the
   ledger doesn't have, oldest first, under the usual budgets. A message not reached
   in time gets a `ReceiptMailAtRisk` row, as today, so step 2 retries it on later
   runs.
3. Set the checkpoint to `H`, and raise `history_expired`.

`H` is read **before** listing, so mail arriving during the sweep is after `H`, and the
next run reads it from the history. Mail both listed by the sweep and in the history
after `H` is skipped by the ledger. If the listing fails, the checkpoint stays as
it was, the run counts as failed, and the next run tries the fallback again.

A **first run** (no row for this mailbox: the first run after deploy, or after the
environment is pointed at another mailbox) runs the same sweep and writes the row. It
is not a failure, so it raises no `history_expired` alert. It logs one line saying the
mailbox's checkpoint was started from a 30-day sweep.

Gmail keeps history for about a week and the sweep covers 30 days, so a cron outage
up to about a week resumes from the history, and one up to 30 days loses no mail
through the sweep. That matches today's 30-day limit for an outage.

## Alerts

All three appear in two places: the **System Status Problems list**, as red lines
that stay until their condition is cleared, and the **daily problems email**, which
lists everything on the Problems list. A failed run clears when a later daily run
succeeds, as today. The two new alerts never close on their own: each stays until a
person dismisses it.

| Alert | Trigger | Text | Clears |
|---|---|---|---|
| Failed run | The mail step returns `listing_failed`: the history, or the fallback's listing, couldn't be read, or an outside call passed its deadline. The run counts as a failure in the cron result | Today's failed-job line for the daily run (unchanged) | When a later daily run succeeds (unchanged) |
| History expired | A run used the fallback because the checkpoint had expired | "Receipt mail: Gmail no longer had the mailbox's change history from {checkpoint's date}, so the last 30 days were read again instead. Mail older than 30 days that was never taken in can't be recovered." | When a person dismisses it |
| Backlog growing | Two runs in a row each ended with `backlog` greater than the run before. *Example:* 50 → 80 → 120 alerts on the run that ends at 120; 0 → 300 → 203 never alerts | "Receipt mail: {N} emails are waiting to be taken in, up from {M} after the last run. Run a catch-up from the mail page, or check the daily run is finishing." (`{N}` reads "at least {N}" when the count stopped short) | When a person dismisses it, even once the backlog is back to 0 |

**Where the lines come from.** History expired and backlog growing are Problems items
built from undismissed `receipt_mail_intake_alert` rows, by the receipt library's
`stuckItems()`. They are dismiss-only, like an expired "mail message": they have
nothing to retry, and whoever may dismiss a receipt item may dismiss them. Dismissing
one stamps `dismissedAt`. A later trigger raises a new row.

**Who gets the email.** The daily problems email, to the lists it already goes to.
Finance's own ageing and held-ceiling alerts keep going to finance.

## The read-only rule

The rule stays as it is: the app reads the mailbox with a `gmail.readonly` grant
and never labels, moves or deletes mail. `users.history.list` and
`users.getProfile` are reads under that scope. The consent CLI keeps refusing any other
scope. What changes is wording that describes how the app reads:

| Where | Today | After |
|---|---|---|
| `docs/architecture/RECEIPT.md`, Mail | "reads one Gmail mailbox with a read-only token. The app never labels, moves or deletes mail." | Unchanged |
| `docs/architecture/RECEIPT.md`, run step 2 | "List the last 30 days, with no stored cursor." | Read the history after the stored checkpoint; the 30-day listing only as the first run and the fallback |
| `checkin-app/src/security/registry.ts`, `gmail.read` | "List/get requests only: a date-window query string and message/attachment ids; no model data." `tiers: []` | History, profile, list and get requests only: the stored history ID (`internal`), a date-window query string and message ids. `tiers: ['internal']`, because the surface sends an `internal` field |
| `MailboxReader` in the receipt contract | `listRecent` and `getRaw` | Adds `history(startId, pageToken)` and `currentHistoryId()`; both read-only |

The egress allowlist needs no change: the host is still `gmail.googleapis.com`.

## Migration

Additive only: two new tables, no change to an existing column, no backfill.

- Old code still serving during the deploy never reads the new tables.
- The first run of the new code finds no checkpoint and runs today's 30-day sweep,
  then writes one. No manual step.
- Rolling back leaves the tables unread; the old code re-lists as today. Rolling
  forward again resumes from the stored checkpoint, or falls back if it has expired
  in between. The ledger makes the overlap harmless either way.

Prod has no receipt data yet, so nothing needs a guard for existing rows.

## Build order

One PR each, merged in this order. Steps 2–4 change no behaviour on their own.

| Step | PR | Contains |
|---|---|---|
| 1 | Boundary | The `gmail.read` registry comment and its tiers, `['internal']`. Ships alone, as a boundary change |
| 2 | Schema | The two tables, their `@sensitivity` annotations, the migration and the regenerated classifications. Nothing reads them yet |
| 3 | Reader | `history()` and `currentHistoryId()` in `packages/receipt/src/lib/gmail.ts`, with the contract change and unit tests. Nothing calls them yet |
| 4 | Alerts | The two Problems items from `receipt_mail_intake_alert`, with dismiss. They read rows nothing writes yet, so they show nothing until step 5 |
| 5 | Intake | The history-driven step 3, the ledger retry step 2, the fallback, the backlog count, and raising the alerts. Rewrites the Mail section of `docs/architecture/RECEIPT.md` and deletes this working doc |

Alerts land before the intake change so the first run that could need one already
has it.

## Open questions

Numbers are fixed IDs. All are decided, and the design above follows them.

| # | Question | Status |
|---|---|---|
| Q1 | **Mail moved out of Spam or Trash.** The history records the move as a label removed, not a message added. Should the run read those records too? *Example:* a receipt lands in Spam on the 3rd and finance moves it to the inbox on the 5th. | **Decided** (coordinator ruling): yes. Taking `SPAM` or `TRASH` off a message counts as mail arriving, so nothing is lost. |
| Q2 | **What counts as "growing".** As written, the alert fires when a run ends with more waiting than the last run. In the burst example, Day 1 (0 → 300) raises it, and Days 2–4 don't. Is one increase enough, or should it take two runs in a row? *With two:* a one-off burst like the example never alerts, and an alert means a run can't keep up with arrivals (say 50 → 80 → 120). | **Decided** (owner): two in a row. A one-off burst that drains on its own doesn't alert. |
| Q3 | **Does the backlog include mail waiting in the retry ledger?** *Example:* a fallback sweep reaches 100 of 400 messages and leaves 300 at-risk rows; counting history alone, the backlog reads 0. | **Decided** (coordinator ruling): yes. The backlog is mail not yet taken in: history after the checkpoint plus the retry ledger. |
| Q4 | **Does the backlog alert clear itself?** *Example:* raised on Day 1, is it still listed on Day 6 when the backlog is 0? | **Decided** (coordinator ruling): it stays until someone dismisses it. Error chips never close on their own. |
| Q5 | **First run.** Does the sweep after a deploy or a mailbox change raise an alert? | **Decided** (coordinator ruling): no. It isn't a failure, so it raises no "history expired" alert, and it is logged. |
| Q6 | **Registry tiers for `gmail.read`.** The request now sends the stored `historyId`, an `internal` column. Should the tiers stay `[]` or become `['internal']`? | **Decided** (coordinator ruling): `['internal']`. The surface lists the tier of the field it sends, in the boundary step. |

## Alternatives considered

- **A write scope to label processed mail.** Weighed and declined: the owner chose to
  stay read-only.
- **Keep re-listing, widen the window.** Moves the edge further out without removing
  it, and makes every run list more.
- **Store the mailbox's current history ID at the start of each run.** A run that stops
  on its budget would skip everything between where it stopped and that ID. Rejected by
  the owner's decision that the checkpoint is the last record fully taken in (see
  Provenance).

## Provenance

Mail intake for #1265. The owner's decisions of 2026-12-01 are written above as
settled: build it; stay read-only on `users.history.list`; the checkpoint is the last
record fully taken in; the ledger stays as the de-duplication guard; retries come from
the ledger; an expired history falls back to one windowed sweep; the three alerts on
the daily email and System Status; filtering matches today's query.
