# Expense's QuickBooks lane

A fully signed-off expense becomes one QuickBooks entry: a Bill to the reimbursee's
Vendor for a reimbursement, otherwise a Purchase from the organisation's payment
account. The app looks for a matching entry first and creates one only when nothing
matches and the books allow it. It tries right after the expense commits, and the
daily `GET /api/cron/qbo-posting` run catches up whatever is left.

This file describes the shape of the code. The package pattern this lane follows (host injection,
own database, in-process crossings, no hosted machine route) is in
`docs/architecture/COMPONENT_ARCHITECTURE.md`. Operator steps for consent and the
per-environment deploy checklist are in `packages/quickbooks/README.md`.

---

## Where the code is

| Code | What it holds |
|---|---|
| `packages/quickbooks/src/client.ts` | The client: readers and the one create request |
| `packages/quickbooks/src/write.ts` | `findOrCreate`, `findOrCreateInKindJournal`, `createVendor`; the closed-books gate |
| `packages/quickbooks/src/match.ts` | `findMatch`: pure, no reads or writes |
| `packages/quickbooks/src/guard.ts` | Which company a deployment may reach; the test-data prefix |
| `packages/quickbooks/src/drain.ts` | The caps' defaults, the fixed timings, the closed-books gate, the run loop |
| `packages/expense/src/lib/expense-qb-processor.ts` | Account resolution, allocation, the outbox commit, stranded recovery, finance's retry |
| `packages/expense/src/qb-write.ts` | Composes the entry from rows the outbound gateway passed |
| `packages/expense/src/lib/expense-qb-poster.ts` | Claim, call, settle; the drain and the orphan sweep |
| `packages/expense/src/lib/expense-qb-drift.ts` | The drift check |
| `packages/expense/src/services/qbMatchService.ts` | Claims, exclusions, finance's match and skip |
| `packages/expense/src/services/reimburseeVendorService.ts` | Linking a reimbursee to a Vendor |
| `packages/expense/src/services/reimbursementStatus.ts` | When a reimbursement was paid |
| `checkin-app/src/lib/expense/configure.ts` | Binds the expense ports |
| `checkin-app/src/lib/quickbooks/client.ts` | checkin's one guarded client, `getQuickBooks()` |

Expense never imports checkin. It keeps its data in its own database,
`EXPENSE_DATABASE_URL`, and reaches QuickBooks through the ports below, which
`configureRuntime` binds at boot without touching a database or the network.

| Port (`quickbooks.*`) | Bound to | Unbound or off |
|---|---|---|
| `reader` | Windowed and by-id reads on the guarded client | Throws `QuickBooksNotConnectedError`, a 503, so "off" never reads as "no entries" |
| `refs` | The `EXPENSE_PAYMENT` role and the reimbursee's Vendor | Null, so nothing is a candidate |
| `vendors` | Finance's Vendor search, verify and create | Null |
| `posting` | The client, the payment account and its payment type, resolved on each call | Null, and a post or a drain answers `unbound` |

`posting` answers null when finance has not set the `EXPENSE_PAYMENT` account, when
QuickBooks is off, or when that account is neither Bank nor Credit Card; the last
case emails finance. A Credit Card account posts as `CreditCard` and a Bank account
as `Cash`.

---

## From signed-off expense to outbox

`checkAndProcessExpense` does nothing while the reimbursee is unknown, a line has
an unfilled sign-off seat, or the expense's tax waits on finance
(`taxWaitsOnFinance`). Approving the tax drains the expense. Past that check, each line must resolve to exactly one
account:

1. An account finance set by hand on a held line wins.
2. A part-numbered inventory line is looked up in the catalog and matched against
   the `AccountMapping` rules, where `*` is a wildcard and a rule naming the exact
   item beats the others. Catalog inputs are snapshotted on the line at sign-off,
   so a later catalog edit cannot move the first post's account. A person's Retry
   or Resubmit before the expense is in QuickBooks reads the live catalog instead,
   replaces the snapshot, and writes a `qb_account_reresolved` audit row for each
   line whose category or account moved.
3. Any other line needs a hand-set account.

A line that resolves to no account or to several raises an `ExpenseHold`
(`NO_MATCH`, `MULTIPLE_MATCHES`, `NO_PART_NUMBER`, `NON_INVENTORY`) and the expense
moves to `qb_on_hold`.

With no holds, one transaction re-reads the sign-offs and the tax wait under the expense lock,
writes each line's tax, shipping and discount share and its `resolvedQbAccount`,
creates the `ExpenseEvent` row, and moves the expense from `qb_pending` to
`qb_complete`. The outbox row carries no data: it says "this expense may post", and
the poster reads the expense and its lines. `@@unique([orgId, expenseId])` makes a
concurrent run harmless.

The value in `resolvedQbAccount` goes out as a QuickBooks account id, and the client
refuses a non-numeric one, so a mapping holding anything else fails the post.

A `qb_complete` expense has usually reached the outbox, which doesn't mean it has reached
QuickBooks. `qbMatchState` tracks that. An expense flagged `backfill` was already
booked by hand, so it lands on `qb_skipped` with no outbox row. An expense that finance
matches or skips from `qb_error` goes to `qb_complete` with no outbox row either, so
nothing posts it later. Finance's skip while the Board's decision is awaited does the
same from any open stage.

### Waiting for the Board's decision

`needsBoardApproval` in `packages/expense/src/lib/signoff.ts` is the one rule for which
expenses wait until the Board's decision is recorded. The posting hold, the sign-off
panel, the form that records the decision and the finance queue all call it, so they
can't disagree. An expense waits when any of these is true and no decision is recorded:

- The receipt total is at or over `boardReviewTotalCents`.
- It is a reimbursement on a signed note, and the total is at or over
  `noteInLieuLimitCents` or any line is in an org-level bucket.
- It is a card charge on a signed note, and any line needs the Board seat.

`noteInLieuLimitCents` is $50 by default. Finance may lower it, or raise it back as far
as $50; only the Board sets it higher.

On a note, the form records the Board's decision in words, with its date and whether it
was made by email or at a meeting. Finance and the Board also see the note's reason and,
from `services/earlierNotes.ts`, how many other notes the same purchaser had approved in
the last 12 months. A bucket approver sees neither.

A note at exactly the limit waits for the Board, the stricter reading of a policy that says
only "below" and "over" $50. The limit doesn't apply to card charges: finance accepts the
missing receipt by signing, unless the line needs the Board seat. An approved program
budget doesn't count as the Board's decision on a reimbursement note, because it doesn't
show that the Board accepted a missing receipt.

Two things about notes are finance's to do by hand:

- When the Board refuses, finance skips the expense with the refusal as its reason and
  tells the person. The app sends no email.
- The Treasurer or the Board may withdraw the right to be reimbursed on a note without the
  Board (Financial Policy §IX.4). The app doesn't enforce a withdrawal, so finance holds
  back its signature until the Board has agreed.

---

## What gets written

`composeWrite` builds one entry per expense with one line per expense line. Each
line carries its price plus its allocated tax and shipping, less its allocated
discount, plus its own account and its bucket's Class. A reimbursement with no
linked Vendor goes to `AMBIGUOUS`. A line whose bucket has no Class leaves the state
unchanged and is retried on each run; the queue shows it as `QB_NO_CLASS`.
A receipt's tip and its fee (a card surcharge, convenience or service fee) are not
spread: each posts as one more line, to the `EXPENSE_TIP` or `EXPENSE_FEES` account,
under the Class of the expense's largest line. An expense with one waits on finance
(`NEEDS_FINANCE`) while its role has no account; the account posted is kept as
`qbTipAccountId` or `qbFeeAccountId` for the drift check.

The memo is the store's name. An expense booked on a signed note
(`noteInLieuOfReceipt`) reads `<store> (note in lieu of receipt)`. The note's reason
(`noteInLieuReason`) is `personal`, so the gateway below strips it and it is never
sent. An entry finance booked by hand and the app matched keeps its own memo.

The poster passes the rows through the outbound gateway (surface
`quickbooks.create`) first, so `composeWrite` sees only the tiers that surface
declares. A field it needs that did not pass fails the post. An expense whose own
data cannot make an entry (no receipt date, no lines, or a line with no resolved
account) goes to `NEEDS_FINANCE` at once with the reason. It is waiting on finance,
not a failed post, so it is not on the Problems list.

**The writer.** `QuickBooksClient` has one private `post`, reached through two
symbol-keyed methods that `packages/quickbooks/src/internal.ts` keeps off the
package's main entry.

| Path | Creates | Limits |
|---|---|---|
| `findOrCreate` | `Purchase`, `Bill`, `Deposit` | Listed fields only, so no `Id` or `SyncToken` can be sent. A Purchase is `Cash` or `CreditCard`; a Check is refused before the request |
| `createVendor` | `Vendor` | `DisplayName` only. A name a Customer holds becomes `<name> (Vendor)`, and an existing Vendor of that name is returned rather than created |
| `findOrCreateInKindJournal` | One gift's `JournalEntry` | Credits only in-kind income, debits only in-kind expense or fixed assets, balanced, positive amounts, matched by key alone |

Expense uses `Purchase`, `Bill` and `Vendor`. Income uses `Deposit`, and in-kind
uses the journal path. Nothing can update, delete, void or pay.

**The key.** `qbKey("expense", expenseId)` goes out as QuickBooks' `requestid` and
into the entry's `PrivateNote` as `[checkin:<key>]`. QuickBooks' own dedup window is
short, so the note is what makes a retry days later safe.

---

## Match before create

For one expense, `findOrCreate` reads entries of the right type within `qbMatchWindowDays`
(seven by default) either side of the receipt date. A Purchase candidate must have the exact
amount and the payment account; a Bill candidate must have the exact amount and the
Vendor. Entries already claimed or excluded are dropped.

| Read finds | Result | `qbMatchState` |
|---|---|---|
| One entry with this expense's key that fits and is free | Link it | `CREATED` |
| This key on an entry that doesn't fit, or beside another key, or on several entries | A person decides | `AMBIGUOUS` |
| One hand-booked entry that fits, and nothing else | Link it | `MATCHED` |
| Any other set of fitting entries | A person decides | `AMBIGUOUS` |
| Nothing | The gate below | |

**The gate.** Nothing dated on or before `closedThrough` is created. `closedThrough`
is the books closing date read from QuickBooks or, with none set, the day before
`ExpenseOrgSettings.qbPostingOnAt` in the organization's time zone. Only an expense
submitted after that switch-on, or one finance asked to book, may be created. The
first drain with `posting` bound stamps the switch-on once and never moves it, so a post that runs before then can
only match. An unreadable closing date, or neither date, creates nothing. The client
re-reads the closing date just before the create, and a create QuickBooks refuses
with fault 6210 counts as closed.

**Claims.** `ExpenseQbClaim` is unique on org, entity and QuickBooks id, because
those ids are unique per entity only. A claim covers expenses and lines alike, so
two records never hold one entry. Every other QuickBooks key carries the entity too:
a line's link is unique on entity and id, and `ExpenseQbMatchExclusion` is unique on
org, entity and id, so excluding Bill N leaves Purchase N a candidate.

### Voided entries

QuickBooks keeps a voided entry's memo, and so the app's key, at a $0 total. Every
lookup for a record's own entry therefore skips a keyed entry that totals $0:

| Lane | Lookup | Skips a $0 keyed entry |
|---|---|---|
| Expense | `lookupOwnEntry`, and `findMatch` on its key hits | Unless the expense itself totals $0 |
| Income | `ownEntry`, which finance's match and dismiss also call | Unless the payout nets to $0 |
| In-kind | `lookupOwnJournal` | Always, since a gift worth $0 or less never posts |

The orphan sweeps in all three lanes skip every $0 entry. So when finance voids an
entry the app created and never linked, the record's next post books a replacement
with no further step: the next drain for expense and in-kind, finance's retry for
income. If finance voided it because the record should never be booked, finance skips
or dismisses the record before that post. An entry a record is already linked to goes
through the drift check instead, where a void shows as an amount change.

The app tells a void only by its $0 total. A keyed entry that finance sets to $0 by
hand, without voiding it, is treated the same way: the record gets a replacement
booking. Finance that zeroes an entry to cancel a booking skips or dismisses the
record, as for a void.

### Match states

| `qbMatchState` | Means | What moves it |
|---|---|---|
| `UNMATCHED` | Not tried yet | The next post |
| `POSTING` | A post holds the claim, `qbClaimedAt` says since when | That post settling, or takeover after 10 minutes |
| `CREATED` | The app's own entry is linked | Terminal |
| `MATCHED` | A hand-booked entry is linked, with a baseline for drift | Terminal |
| `AMBIGUOUS` | Several candidates, or no Vendor | Finance |
| `UNBOOKED` | Not in QuickBooks, and the app may not create it | Finance |
| `POST_FAILED` | Re-armed by a retry, or taken over from a stale claim, on its way to a post | That post, or the next drain |
| `NEEDS_FINANCE` | A post failed (stuck, with `qbFirstFailedAt` and `qbLastError`), the expense's own data cannot make an entry, or the app may already have booked it and cannot tell | Finance, or Retry on the Problems list |
| `SKIPPED` | Finance skipped it, with a basis and a reason | Terminal |
| `NOT_TEST_DATA`, `TEST_DATA_REFUSED` | Stopped by the test-data gate | Re-checked each run |

The test-data gate works by environment. Outside production only an `isTestData`
expense whose vendor name starts `TEST-` posts; production never posts an
`isTestData` expense.

---

## Running a post

`postExpenseToQb` holds no lock while it talks to QuickBooks. It has three steps:

1. **Claim.** Under the row lock it re-reads the outbox row, the reimbursee, the
   sign-off seats, the tax wait and the line approvals, builds the entry, and sets `POSTING`. A
   post that may create stamps `qbCreateAttemptedAt` the first time, and the stamp
   never moves. A hold makes the post wait; on a closed expense it also raises
   `QB_POST_HELD`, since the app takes no further sign-off on it. A closed expense
   is held only for a missing submitter or Treasurer seat, an unapproved line, tax
   waiting on finance or an unknown reimbursee. Its Board seat and Board approval were settled at the outbox
   commit, so later changes to the reimbursee's membership or the Board-review total
   do not hold it.
2. **Call.** If `qbCreateAttemptedAt` was already set, it first reads what QuickBooks
   created since then and keeps entries carrying this key, so it finds an entry even
   after finance re-dated it. Otherwise it goes straight to `findOrCreate`.
3. **Settle.** A new transaction applies the result only if the claim is still on
   the row. A post that lost its claim after creating an entry raises
   `QB_DUPLICATE_TO_VOID`, naming the entry.

A crash after QuickBooks accepts and before settle is therefore safe: the post that
takes over the stale claim finds the entry by key instead of creating a second one.

### The cron

`GET /api/cron/qbo-posting` answers only to `QBO_POSTING_CRON_SECRET`, runs daily,
and returns `{}`. Counts go to the log, and a failed step is recorded on the cron
run. Expense's step, `runExpenseQbPosting`, runs first, ahead of the donation
hand-over, in-kind and income, and each lane fails on its own. It has four parts,
each also failing on its own:

- `recoverStrandedQbExpenses`: expenses a crash left in `qb_pending` with no outbox
  row, at most 50. An expense that failed to prepare for QuickBooks (account
  resolution, the catalog, the outbox commit) is in `qb_error`, stuck with
  `qbFirstFailedAt` and `qbLastError` until finance retries, matches or skips it on the
  expense's page or a person retries it from the Problems list.
- `drainExpenseOutbox`: every outboxed expense not yet in QuickBooks, oldest receipt
  first, then the orphan sweep.
- `checkQbDrift`: the drift check below.
- `sweepOutcomeNotices`: hands the outcome emails still owed to a receipt's uploader
  and the person reimbursed to checkin's email outbox, at most 50. A failed send is the
  outbox's stuck item; the sweep never resends one. A hand-over that fails leaves the
  notice stuck on the Problems list (`outcome email`, with Retry) and fails the run's
  `outcomeNotices` part; the sweep never hands a stuck notice over again.

Expense's non-QuickBooks catch-up, `runExpenseCatchUp` (intake replay and catalog
events), runs from `/api/cron/reconcile-shopify` instead.

### A failed post

A QuickBooks throttle (HTTP 429, after the client's one retry) is not a failure: the
post releases its claim and leaves the expense as it was, nothing is recorded or
reported. The drain tries it once more after the client's pause; a second throttle
ends the run, and the rest wait for the next run. A throttled
"book it" or retry answers 503 and asks finance to try again in a minute.

A transient failure on the drain (a timeout, a network error or a 5xx answer) gets one
automatic retry. The post releases its claim, leaves the expense as it was, and counts
the failure in `qbTransientFailures`; nothing is reported, and the next run posts it
again. If that retry fails transiently too, the expense goes to finance as below. The
count survives a restart. It resets when a post settles without failing, when finance
settles the expense, and when finance retries it. Finance's retry and "book it" get no
automatic retry: they answer at once. Nor does a failure building the entry from the
app's own records, before any QuickBooks call.

Any other failed post, whatever its cause, leaves the expense at `NEEDS_FINANCE`, stuck.
`qbFirstFailedAt` keeps the first failure's time and `qbLastError` the latest error;
a refusal's error is "QuickBooks refused: code N (request R)", never the fault text.
The fault text goes to `qbFaultText` alone, a `finance`-tier column that only finance's
view of the expense page receives; it is never logged or put in a note or audit row.
The drain never retries a stuck expense and never stops on a failure: an outage
over two runs leaves every expense it reached stuck. Finance's retry, or Retry on the Problems list
(`retryStuckItem`), runs the post once; the claim and the key lookup make it safe to
repeat. A post that settles clears both fields. The failure's kind is still reported
to the on-failure port.

### Limits

| Limit | Value | What happens |
|---|---|---|
| Entries created per drain | `qbMaxCreatesPerRun`, 25 by default | The run stops and logs; the rest wait |
| Entries created per day, from midnight in the organization's time zone | `qbMaxCreatesPerDay`, 50 by default, counted from `qb_created` audit rows | Posts wait, finance's "book it" included |
| Drift reads per run | 25 | The slice moves each UTC day, so every entry is checked in turn |

The two create limits and the match window are org settings, read once per drain run;
finance lowers a limit, raising one takes the Board, and finance or the Board moves the
window either way, from 1 to 30 days. The drift check reads each entry by its id, so
neither the window nor a re-dated entry makes a linked entry read as gone. These caps count entries;
nothing caps the total amount. Hitting a drain cap writes a
log line.

---

## What finance does

Finance works these from the one finance queue, which reads most reasons from the
expense's state.

| Action | Service | Effect |
|---|---|---|
| Pick a candidate | `matchExpenseToQb` | `MATCHED`; needs every sign-off |
| Book it | `bookExpenseToQb` | One post with creating allowed; still matches first and stops at the closing date |
| Retry | `retryQbPost` | Re-resolves accounts from the current mappings and the live catalog, posts once |
| Skip, as booked by hand or not to be booked, with a reason | `skipExpenseQb` | `SKIPPED` for good; refused to a conflicted person. Also open while the expense waits for the Board's decision, but only as not to be booked |
| Exclude an entry, with a reason | `excludeQbTxn` | That id is never a candidate again for that entity type |
| Link or create a Vendor | `reimburseeVendorService` | The reimbursee's Vendor is set; a same-name Vendor must be confirmed by picking it. Any finance holder may link, a conflicted one included |
| Set an account on a held line | `setHeldLineAccount` | Clears the hold on resubmit |

Match and skip first look for the app's own entry when a create may have landed. If
it is there, the expense links to it as `CREATED` in place of the action, unless
the expense's tax waits on finance; then the action is refused and nothing links.
When the look can't tell (QuickBooks is unreachable, the read fails, or the entry is
held or ambiguous), the action is refused with `QUICKBOOKS_UNSURE`. Finance may then
confirm they checked QuickBooks, and the skip goes ahead; the audit row keeps the
confirmation and the refusal it answered. The confirmation overrides nothing else.

A match or skip of an expense in `qb_error` also moves it to `qb_complete` and resolves
its open account holds, in the same transaction. It then owes the reimbursement email,
except when finance skips it as not to be booked. A skip while the expense waits for the
Board's decision closes it the same way; the wait is checked again under the expense lock,
so a decision recorded first refuses the skip.

Three questions have nothing else to record their answer, so they are flags closed
with a required note: `QB_DUPLICATE_TO_VOID`, `QB_DRIFT` and `QB_POST_HELD`.

---

## Checks after posting

**Drift.** `checkQbDrift` re-reads each `CREATED` and `MATCHED` entry by its
QuickBooks id, so an entry re-dated any distance is still found. A created entry is compared with what the
app posted (amount, date, key, accounts, Vendor). A matched entry is compared with
its baseline, and the accounts on it are compared only when the baseline recorded
them, because they are finance's. Any difference, or a missing entry, raises
`QB_DRIFT` with what QuickBooks showed. An open `QB_DRIFT` whose entry matches again
is checked off by the system with "Resolved in QuickBooks" and the date, counted as
`resolved`; the close matches the `observed` it read, so a finance check-off or a new
drift landing first wins. The check only reads QuickBooks; its writes
are in the expense database, where it raises the flags and stores a baseline for a
matched entry that has none, raising nothing for that entry on that run.

**Orphan sweep.** `sweepExpenseQbStrays` reads the Purchases and Bills created since
the oldest create attempt in the last 30 days. An entry carrying an expense's key
that the expense does not hold raises `QB_DUPLICATE_TO_VOID`, asking finance to void it
or link it; on a skipped expense, to void it or leave it if it is the real entry. A read that reaches its
cap of 10,000 entries emails finance, because some entries went unchecked.

---

## Reading QuickBooks

Transaction reads are windowed: `purchasesBetween`, `billsBetween` and the others
take a date range of at most 93 days and refuse anything wider, so no reader can walk
the company's history. Past expenses with no receipt stay in QuickBooks and are only
ever matched against.

Four kinds of read have no date window: `createdSince`, by creation time up to 10,000 entries;
by-id reads; `bookCloseDate`; and the reference lists of accounts, Classes and
Vendors.

**When a reimbursement was paid.** QuickBooks is the system of record, and receipt
asks through `ReimbursementStatus.forReceipts`. A Bill counts as paid when its
balance is 0 and it links BillPayments, on the latest payment's date. A backfilled
receipt's hand-booked Purchase counts as paid on its own date.

---

## The connection

checkin has one client, built in `checkin-app/src/lib/quickbooks/client.ts` and shared
by every library with a QuickBooks port. `getQuickBooks()` answers null while
QuickBooks is off, and rebuilds the client every minute.

**Tokens.** The app invokes the refresher Lambda (`QBO_REFRESHER_FN`,
`qbo-refresher-function/`) with `{ "action": "current" }` and keeps the access token
in memory until five minutes before expiry. The refresher alone holds the refresh
token and the client secret. The app holds neither, stores no token in a database or
file, and never refreshes; an expired token is an error for the caller to retry. The
app also checks that the refresher's answer names the configured company and the keys
this environment allows.

**Which company.** `assertQboTarget` decides from our own config, never from anything
QuickBooks returns:

| `CHECKIN_ENV` | Reaches |
|---|---|
| `prod` | The production API and `QBO_REALM_ID` |
| `dev` | The sandbox API, and only the realm in `QBO_SANDBOX_REALM_ALLOWED` |
| anything else, unset included | Nothing |

Off production, the token must come from Intuit's development keys
(`QBO_DEV_CLIENT_ID`), and production refuses those keys. Every sandbox write carries
a test marker and must not name the organisation; `assertPayloadMarked` checks the
final request body.

---

## The capital register

`CapitalAsset` is this app's record of fixed-asset numbers, and it stays in expense's
database. The poster sends no asset number to QuickBooks.

Capital is a decision on the line it is about: an expense line, or a gift line in
bulk-donation. Both take the same two steps, designate each line, then set each
capital line's period and owner, through one module, `services/capitalReview.ts`,
written against a `CapitalLineStore`. The expense binds the store to its lines, its
audit log and its state; bulk-donation binds it to the gift's lines and its workflow
events. Whether a record goes to review at all is `classifyCapital`, run on an
expense as it reaches capital review and on a gift at accept
(`giftCapitalReviewNeeded`). Capital steps open only once the record can no longer
be sent back or withdrawn, so nothing in the app undoes an asset.

`lib/capital-register.ts` is the only code that adds assets, and assets are only
ever added:

- `registerAssets` mints one row per unit, each linked to its source line
  (`sourceKind`, the expense line or the gift line, and `unitIndex`). A repeat for
  the same line returns the same numbers. Each mint writes a
  `capital_asset_registered` org audit row.
- The next number comes from `CapitalAssetSequence`, one row per org holding the
  highest number ever issued, locked for the transaction, so concurrent mints
  serialise and a number is never issued twice. A mint starts from the higher of
  that number and the register's own highest, imported assets included.
- A number is `ITFA` and at least three digits (`ITFA007`, `ITFA100`, `ITFA1000`).
  `formatItfa` writes it, and a trigger on `capital_assets` pads a shorter one, so
  one number can't be stored at two widths.
- An expense registers inside its period step's transaction. A gift's period step
  commits on the gift's side; the in-kind drain then calls
  `registerGiftLineAssets` and stamps the gift line, and the gift does not book
  until every capital line is stamped.
- A row with `seeded: true` is a historical asset, imported with the number
  QuickBooks gave it. Nothing in the app adds one. A backfilled expense's capital
  line is only linked to these rows (`linkAssets`), never given a new number.
