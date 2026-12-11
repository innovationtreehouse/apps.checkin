# Program order seats: a table, not the audit log

Which people a Shopify order has already seated in a program is read today partly from audit-log JSON. Audit logs record actions and never perform them, so this design gives the record its own table.

Code read at `main` `28ed5480e`. Paths are under `checkin-app/src/`.

## The problem

`peopleSpentBy` (`lib/finance/reconcile/program.ts:124`) returns the people an order has seated in a program. It unions three sources:

- `ProgramParticipant` rows in the program, ACTIVE or WITHDRAWN, still carrying the order;
- `AuditLog` `DELETE` rows whose `oldData.shopifyOrderId` is the order (a removed place);
- `AuditLog` `EDIT` rows whose `newData` has `status` WITHDRAWN and the order (a withdrawn place whose re-enrolment later cleared the order off the row).

Callers: `unspentSeats` (`lib/programs/activateEnrollment.ts`, used by `activateProgramEnrollment` and `enrollByHandIn`), and `seatsSpentBy` (`orderEntitlesEnrollment`, `unspentOn` in the reconciler).

If an audit row is missing, the order's seat is free again, and the order can seat its person a second time (the #2358 failure). An audit row can be missing because it was pruned, edited, or never written by a new exit path that forgot it.

## Writers today

| Path | What it does to the order on the row | Audit row | Same transaction as the change? |
|---|---|---|---|
| `activateProgramEnrollment` guarded PENDING→ACTIVE flip | sets it | none | n/a |
| `enrollByHandIn`, basis `MATCHED_ORDER` | sets it | `EDIT`, full row | yes (`tx`) |
| `participants/route.ts` DELETE, mode `remove` (`deleteAndReleaseHold`) | deletes the row | `DELETE`, `oldData` = row | yes: `ExitOptions.audit` runs on the exit's `tx` |
| `participants/route.ts` DELETE, mode `withdraw` (`withdrawParticipant`) | keeps it, row WITHDRAWN | `EDIT`, `newData` = row | yes, same |
| `participants/route.ts` POST re-enrolment (`reenrollPaid` / `reenrollComp`) | clears it | `EDIT`, new row | yes, but the seat's record is the earlier withdraw audit |
| `person/merge/execute.ts` `moveJoinTables` | row moves to the keeper | merge audit | yes; the old exit audits keep the merged-away id |

So the audit rows that matter are written inside the transaction that changes the row. The weakness is not a split transaction. It is that the record of a spent seat lives in a table whose job is to record, and that a merged-away person's exit audits keep a person id that no longer exists.

## The design

### Table

```prisma
/// One seat an order has spent: the order seated this person in this program.
/// Written with the seating, never removed by an exit or a re-enrolment.
model ProgramOrderSeat {
  /// @sensitivity:internal
  shopifyOrderId String
  /// @sensitivity:public
  programId      Int
  /// @sensitivity:public
  personId       Int
  /// @sensitivity:internal
  seatedAt       DateTime @default(now())

  program Program @relation(fields: [programId], references: [id], onDelete: Cascade)
  person  Person  @relation(fields: [personId], references: [id], onDelete: Cascade)

  @@id([shopifyOrderId, programId, personId])
}
```

Both keys cascade. Merge moves a person's seats before it deletes them, so the cascade frees seats only when a person is deleted outside merge (the NextAuth `deleteUser` adapter); the person is gone, so their seats go with them.

Tiers follow `ProgramParticipant` (`programId`, `personId` public; `shopifyOrderId` internal). No `@financeMark`: no amount, and the row adds nothing the participant row does not already mark. No route reads the table, so it needs no route binding; the scope validator still needs an `OPT_OUT_PENDING_ROUTE` entry, which ships first in its own boundary PR (#4217).

### Writers

Each inserts with `createMany({ skipDuplicates: true })` on the same `tx` as the seating write:

1. `activateProgramEnrollment`: after a flip that matched (`released || unheld`), insert `(shopifyOrderId, programId, personId)`. Already under the order's lock (`unspentSeats` reads under it).
2. `enrollByHandIn`: when `order` is set, insert the same.
3. Person merge, `moveJoinTables`: move the merged-away person's seats to the keeper; a seat the keeper already holds for the same order and program is dropped (one person, one seat). The Person-FK merge guard test will demand this.

Exits and re-enrolment write nothing: the seat stays spent.

### Reader

`peopleSpentBy` becomes one `programOrderSeat.findMany({ where: { shopifyOrderId, programId } })`. The participant query and both audit queries go.

### Backfill

One idempotent `INSERT … SELECT … ON CONFLICT DO NOTHING`, from:

- `ProgramParticipant` rows with an order and status ACTIVE or WITHDRAWN (what `fromWhere` matches today);
- `AuditLog` rows the current reader matches, the person id mapped through `PersonMerge` (`fromId → toId`, followed to the end of the chain), and skipped only if no live person is left.

`seatedAt` comes from the audit's `timestamp` where there is one, else the migration's time.

## Releases

Old code keeps serving through the rolling deploy after the migration has run, and old code does not write the new table. So:

**Release 1 (expand).** Migration: create the table, run the backfill. Code: the three writers above. `peopleSpentBy` unchanged. Tests: unit tests that each writer inserts on the seating `tx`; the merge guard covers the new FK.

**Release 2 (cut over), opened only after release 1 is in prod.** Migration: rerun the same backfill, which catches seats old code spent during release 1's drain window. Code: `peopleSpentBy` reads only the table. Tests: an integration test that seats a child on order O, withdraws, re-enrols as unpaid, deletes the order's audit rows, then replays O and finds the child still pending with the order judged spent.

The audit rows stay; nothing reads them for behaviour.

## Out of scope

- Which people a short order seats when several are waiting: a separate race.
- Membership orders, which do not use this path.
