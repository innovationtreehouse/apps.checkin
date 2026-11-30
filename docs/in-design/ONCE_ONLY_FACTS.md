# Once-only facts in their own tables

Design for architectural-review finding G9. Deleted when the second release
below merges.

## Problem

When a family's store order is refunded, cancelled or disputed, the app writes
down "this order's money went back" so that no later payment or background-check
step can ever turn that order into an active membership or program place. The
same note stops it even after the Board resolves the refund flag. Two more notes
work the same way: "this refund's restocked seats have been settled for this
program" and "this test order's seats have been given back for this program".
Each must exist at most once, because the store resends its notifications and a
second settlement would move stock a second time.

All three notes are rows in the general audit log, told apart by a label and
found by searching inside each row's free-form data. Nothing in the database
stops a second copy. "Once" holds only because every writer first takes a
named lock, searches, and inserts only if it found nothing. A future writer that
forgets the lock, or searches with a slightly different key, can write the note
twice and settle the same refund twice. The database cannot catch the mistake,
and no test fails until two notifications race in production.

## Objective

Each of the three facts lives in its own table whose unique key is the thing
that must happen once. A second insert of the same fact is refused by the
database, whoever writes it and whether or not they took a lock. The one lock
that also protects an ordering (a refund arriving while a payment activates)
stays, and the doc states exactly what ordering it keeps.

## Executive summary

- **Families and the Board:** no visible change. A refunded order still never
  activates; a resent refund still moves stock once.
- **Code:** three small tables. Two of the three locks go away; the claim
  becomes one insert that reports whether it won. The reversal lock stays,
  because uniqueness alone cannot order a refund against an activation that is
  still in flight (§3).
- **Data:** the first migration copies every existing note the current code can
  see into the new tables, so the move is safe for whatever production already
  holds. Nothing is read from production to design it.
- **Releases:** two. The first creates and fills the tables and runs both
  old and new bookkeeping side by side, so pods still running the previous
  release during the deploy drain stay correct. The second copies once more to
  catch notes written by those draining pods, then deletes the old bookkeeping.
- **Cost:** two migrations of create-and-copy, no destructive step; one-time
  dual-read code that lives for one release.

## 1. What exists today

| Fact | Audit label | Written by | Read by | "Once" today |
|---|---|---|---|---|
| Order reversed | `ShopifyOrderReversal` | `recordReversal` (`finance/reconcile/exceptions.ts`) | `isOrderReversed` (payment, background-check settle, program activation, enrol-by-hand) | advisory lock class 3 on the order id, then JSON search on `newData.shopifyOrderId`, then insert |
| Refund restock settled for a program | `ShopifyRefundSettlement` | `claimRefundSettlement` → `claimOnce` (`finance/reconcile/reversals.ts`) | only the claim itself | advisory lock class 2 on `"<refundId>:<programId>"`, then JSON search on `newData.key` + `secondaryAffectedEntity`, then insert |
| Test order's seats given back for a program | `ShopifyTestOrderStock` | `returnTestOrderStock` → `claimOnce` | the claim, and `testOrderStockReturned` | advisory lock class 2 on `"test-order:<order>:<programId>"`, same search |

A fourth note, the per-refund record of which lines were restocked
(`ShopifyRefundRestock`, written by `recordRestock`), uses the same
lock-search-insert pattern. It is not in the G9 finding; question Q1 asks whether
it moves too.

Ordinary history reads of the audit log (who spent a seat, what a membership
did) are real audit reads and stay as they are.

## 2. The tables

All three are internal bookkeeping with no route reading them. Every field is
`/// @sensitivity:internal`. None carries a foreign key: a note must outlive what
it names, as the audit row did, and the copy (§5) must never fail on a program or
order that no longer exists.

```prisma
/// An order whose money went back. Once a row exists, no payment or clearance
/// activates anything on this order.
model OrderReversal {
  shopifyOrderId String   @id
  kind           String?  // first reversal kind seen; null only on a copied row that named none
  recordedAt     DateTime @default(now())
}

/// A refund's restocked seats, settled once per program.
model RefundRestockSettlement {
  refundId  String
  programId Int
  claimedAt DateTime @default(now())
  @@id([refundId, programId])
}

/// A test order's seats, given back once per program.
model TestOrderStockReturn {
  orderLegacyId String
  programId     Int
  claimedAt     DateTime @default(now())
  @@id([orderLegacyId, programId])
}
```

The unique keys are the primary keys: `OrderReversal` on `shopifyOrderId`,
`RefundRestockSettlement` on `(refundId, programId)`, `TestOrderStockReturn` on
`(orderLegacyId, programId)`. `testOrderStockReturned(order, program)` becomes a
primary-key lookup instead of a JSON search.

`kind` keeps today's behaviour: the first reversal recorded on an order wins, a
later chargeback on a refunded order adds nothing. No reader uses `kind`; it is
there for a person reading the table.

## 3. Insert-once, and the one lock that stays

### 3.1 The two claims: the lock goes

A claim is one statement:

```sql
INSERT INTO "RefundRestockSettlement" ("refundId", "programId") VALUES ($1, $2)
ON CONFLICT DO NOTHING
```

In Prisma, `createMany({ data: [row], skipDuplicates: true })` emits exactly
this and returns `{ count }`; the caller has won the claim when `count === 1`.
It does not throw on a duplicate, so it is safe inside a transaction (a plain
`create` hitting the key would abort the transaction).

When two deliveries insert the same key at once, Postgres makes the second wait
on the first's uncommitted row. If the first commits, the second inserts
nothing; if the first rolls back, the second inserts. That is the whole job the
advisory lock and the search did, now done by the index. A writer that forgets
any lock cannot duplicate.

What the lock never did and this does not do either: the claim is taken before
the stock moves, so a crash between the two loses the settlement rather than
repeating it. That trade stays as it is today.

### 3.2 The reversal: uniqueness moves to the key, the lock stays for ordering

`recordReversal` becomes `INSERT ... ON CONFLICT DO NOTHING` into
`OrderReversal`, so two refunds, or a refund and a cancellation, on one order
write one row with no lock needed for that.

The lock is still needed for a different reason. A refund webhook does two
things: it records the reversal, then it looks up which membership application
or program places carry this order and raises a flag on each. An activation
does the mirror image inside one transaction: it checks for a reversal, then
writes the order onto the application or places and marks them active. The
ordering that must hold, for every order:

> For an activation transaction A and a reversal recording R on the same
> order, **either** R's row is committed before A checks for it (A refuses to
> activate), **or** R's row is inserted only after A has committed (so the
> refund's lookup that follows R sees the rows A activated and flags them).

Without a lock, this interleaving breaks it:

1. A checks: no reversal.
2. R inserts its row and commits.
3. The refund's lookup runs: A has not committed, so no row carries the order
   yet. Nothing is flagged.
4. A commits: an active place on a refunded order, with no flag until the
   nightly reconcile pass happens to read it.

A unique key cannot prevent this. R's insert conflicts with nothing A wrote; A
only read. So the activation keeps taking the order's advisory lock (class 3)
before its check, and `recordReversal` keeps taking it before its insert. R then
waits at step 2 until A commits, and the lookup at step 3 sees A's rows.

What changes is what a forgotten lock costs. Today a writer that skips it can
write a duplicate ledger row and race the ordering. After this change it can
only race the ordering. To keep that from happening, `recordReversal` remains
the only code that inserts into `OrderReversal`, and a source guard test (in the
style of the existing drift-guard tests) fails if any other file writes to the
model.

Alternatives considered for the ordering, and why not:

- **Row lock instead of advisory lock.** There is no row to lock before the
  first reversal exists, and the order has no row of its own in this database.
- **SERIALIZABLE isolation on both sides.** Correct, but every activation and
  refund path then has to retry on serialization failure. Much larger change
  for the same guarantee.

## 4. Worked example: one refund delivered twice while a payment activates

Order 5001 buys one public seat in program 7 for child 42. The store sends the
payment notification (activation A) and, moments later, refund 900 restocking
that seat. The refund notification arrives twice (D1, D2), on two pods, at the
same time as A. After the second release:

| Step | A (payment) | D1 (refund 900) | D2 (refund 900, redelivered) |
|---|---|---|---|
| 1 | takes program 7's stock lock, takes order 5001's reversal lock, finds no `OrderReversal` row | | |
| 2 | | records the restocked lines of refund 900; calls `recordReversal`: waits on 5001's lock | records nothing new for refund 900; waits on 5001's lock |
| 3 | marks child 42 ACTIVE with order 5001; commits; lock released | | |
| 4 | | gets the lock; inserts `OrderReversal(5001, REFUND)`, 1 row; commits | gets the lock; insert hits the key, 0 rows; commits |
| 5 | | finds child 42's place on order 5001; raises REFUND for the Board | same lookup; the flag upsert finds D1's row, nothing new |
| 6 | | inserts `RefundRestockSettlement(900, 7)`, 1 row: takes the restocked seat back off sale (−1) | same insert waits on D1's uncommitted row, then 0 rows: skips |

Stock moved once, one flag was raised, and child 42 stays enrolled under the
flag until the Board decides, as today.

If instead D1 reaches step 4 before A's check, A finds the `OrderReversal` row
and refuses. Its refusal path records the reversal again (0 rows), raises
REVERSED_BEFORE_ACTIVATION, and tries to claim each recorded refund for program
7. Whichever of A's refusal and D1 inserts `(900, 7)` first settles the seat;
the other gets 0 rows and moves nothing.

During the first release, D2 may be served by a pod still on the previous
release. That pod takes lock class 2 on `"900:7"` and searches the audit log.
Because the first release still writes the audit row and still takes the same
lock (§6), the old pod either waits for D1 and finds D1's audit row, or claims
first, in which case D1 finds the old pod's audit row. Either way stock moves
once.

## 5. Copying what production already holds

The first migration creates the tables and copies every existing note the
current code would see. "Would see" is exact: the copy matches on the same
fields today's searches match on, so the move neither unblocks an order nor
blocks a new one.

- `OrderReversal`: audit rows labelled `ShopifyOrderReversal` whose
  `newData.shopifyOrderId` is a JSON string. `kind` from `newData.kind` (null if
  absent), `recordedAt` from the row's timestamp. Earliest row per order wins.
- `RefundRestockSettlement`: rows labelled `ShopifyRefundSettlement`. The
  program is `secondaryAffectedEntity`; the refund id is `newData.key` with its
  trailing `:<programId>` removed. Rows whose key does not end that way are ones
  today's search cannot match either, and are skipped.
- `TestOrderStockReturn`: rows labelled `ShopifyTestOrderStock`. The program is
  `secondaryAffectedEntity`; the order id is `newData.key` with the
  `test-order:` prefix and the trailing `:<programId>` removed. Same rule for
  keys that do not parse.

Each copy is `INSERT ... SELECT DISTINCT ON (<key>) ... ORDER BY <key>, id ON
CONFLICT DO NOTHING`, so it tolerates duplicates already in the audit log
(keeping the earliest) and can run again safely. The migration is wrapped in
`BEGIN; ... COMMIT;`, has no destructive step, and needs no row counts from
production. `migration-safety.yml` applies it to a populated database; an
integration test in the implementation PR inserts legacy audit rows of each kind
(including a malformed key and a duplicate) and asserts what the copy produces.

## 6. Release order

The deploy runs migrations to completion, then rolls pods over while pods on
the previous release keep serving for the drain window. Those pods know only
the audit-log bookkeeping. They read it, and they write only to it.

### Release 1: expand, copy, run both

Migration: create the three tables and run the §5 copy.

Code, for each of the three facts:

- **Read** (`isOrderReversed`, `testOrderStockReturned`): true if the new table
  has the row **or** the audit log has the old note.
- **Claim / record**: in one transaction, take the same advisory lock as today
  (class 3 for a reversal, class 2 for a claim); if the audit log already has the
  old note, the fact is already recorded; otherwise insert into the new table
  with `skipDuplicates` and, if that inserted a row, also write the audit row
  exactly as today. A claim is won only when the new-table insert returned 1.

Why each piece is needed during the drain:

- The lock and the audit row let a previous-release pod, which locks and
  searches only the audit log, see a fact a new pod recorded (§4, last
  paragraph).
- The audit-log read catches facts a previous-release pod records after the
  migration's copy ran.
- Deciding the claim by the new-table insert (not the pre-check) means the
  release-1 code is already correct against release-2 pods that take no lock
  (§3.1).

### Release 2: second copy, then delete the old bookkeeping

Opened as a draft and held until release 1 is published and deployed to
production, per the repo's ordered-release rule. Merging release 1 to `main`
alone deploys only dev.

Migration: run the §5 copy again. By then no previous-release pod runs, so
every note the drain wrote only to the audit log is in the audit log and gets
copied. Release-1 pods draining during release 2's deploy write to the new
tables themselves, so nothing is missed.

Code deleted:

- the audit-log searches: `ledgerRow` in `exceptions.ts`, the `auditLog.findFirst`
  in `claimOnce` and in `testOrderStockReturned`;
- the advisory lock in `claimOnce` and, with it, `REFUND_SETTLEMENT_ADVISORY_CLASS`
  (unless Q1 leaves the restock record on the audit log, which still uses it);
- the audit-row writes for the three labels, if Q2 is answered "stop";
- the label constants `REVERSAL_LEDGER_TABLE`, `REFUND_SETTLEMENT_TABLE`,
  `TEST_ORDER_STOCK_TABLE`;
- test clean-up that deletes audit rows by these labels
  (`membershipRefundGate`, `programRefundGate`, `programRefundRace`,
  `reconcile`, `paidBeforeSigning`, `paidBlockResume`,
  `paidWhileBlockedResolve` integration tests), replaced by clean-up of the new
  tables.

Kept: `ORDER_REVERSAL_ADVISORY_CLASS` and its lock on both the activation and
`recordReversal` sides (§3.2), and the source guard test.

The old audit rows are not deleted. They are history, and leaving them costs
nothing.

## 7. Tests

- Concurrent claims of one key with no lock taken: exactly one wins (replaces
  the lock-based concurrency tests for claims).
- The existing reversal-vs-activation race tests stay and keep passing with the
  lock; one asserts two concurrent `recordReversal` calls leave one row.
- Release 1 only: a fact present only as a legacy audit row is honoured by every
  read and claim.
- The copy test from §5.
- The source guard: only `recordReversal` writes `OrderReversal`.

## Open questions

| # | Question | Recommendation |
|---|---|---|
| Q1 | Does the refund-restock record move too? | Yes, same releases |
| Q2 | After release 2, do the three facts keep writing an audit row as history? | Stop |
| Q3 | Two releases, or one? | Two |

### Q1. Move the refund-restock record as well?

`recordRestock` keeps, per refund, the lines the refund put back in stock, so an
activation that arrives later can take those seats back off sale. It uses the
same lock-search-insert pattern under lock class 2, keyed on the refund id. It
was not named in G9, but it has the same weakness: two deliveries of refund 900
that both skip the lock would record its lines twice, and
`claimRecordedRestocks` would then count the restocked seats twice.

Its shape differs. One refund has several lines, and the same variant can appear
on two lines that name different children, so the unique key cannot be per
line. It would be a `RefundRestock` row unique on `refundId`, holding the lines
(as rows of a child table or a JSON column), written with the same
insert-once.

- **A. Move it in the same two releases (recommended).** Lock class 2 then
  disappears entirely in release 2, and every once-only fact in this area is a
  database guarantee.
- **B. Leave it on the audit log.** Smaller change; lock class 2 stays for this
  one writer, and the weakness G9 names stays for it.

### Q2. Keep writing the audit rows after release 2?

Release 1 must write them (§6). After release 2 nothing reads them. Each is a
system-actor row with no person's action behind it and an affected entity of 0
for a reversal; the new table already records when the fact was first seen.

- **A. Stop (recommended).** The new tables are the record. A person auditing a
  refund still has the Board's PaymentException row and its resolution.
- **B. Keep writing them.** The audit log keeps one place to see every system
  step, at the cost of a second write that nothing checks.

Example: refund 900 settles program 7. Under A, the trace is the
`RefundRestockSettlement(900, 7)` row plus the stock change. Under B there is
also an audit row labelled `ShopifyRefundSettlement` with the same content.

### Q3. Two releases, or one?

The store has not issued a refund in production, so the reversal and settlement
notes may not exist there yet. Test orders and cancellations may. With one
release, the code would read only the new tables from the start; any note a
draining previous-release pod writes during the deploy, a few minutes long,
would be invisible.

- **A. Two releases (recommended).** Correct for any data and any timing, at the
  cost of one release of dual-read code. Does not depend on a fact about
  production that may have changed by the time this ships.
- **B. One release.** Simpler. A refund or test order arriving during the drain
  and handled by an old pod could be settled again by a new pod on redelivery,
  or a reversal recorded by an old pod could fail to block an activation on a new
  pod until the nightly pass flags it.
