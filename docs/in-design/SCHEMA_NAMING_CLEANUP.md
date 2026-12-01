# Schema naming cleanup

A plan for four naming findings that reach the database schema. Nothing here is
built yet; the open questions at the end decide what gets built.

## Problem

Some names in the database say something other than what the data is, so a
reader of the code gets the wrong idea:

- **Program dates look like moments.** A program's start, end and off-sale
  dates are calendar days, but they carry the naming the app uses for an exact
  time of day. An event's start and end really are times, and the two look
  identical. Someone handling a program date can treat it as a time and shift it
  by a time zone.
- **A budget bucket is called "owner" in the donation library.** The donation
  library records which bucket a gift is booked to under the name "owner". In
  the main app, "owner" on a bucket means the person who owns its budget. The
  same word holds a bucket in one place and a person in another.
- **A retired word survives.** The Treehouse has no staff, but one kind of
  trusted-adult record is labelled "staff entered", and the Board sees the
  label "STAFF ENTERED" on the card. Several schema notes still say "staff".
- **The sign-in tables still say "participant".** Two sign-in tables keep a
  column named after "participant", the old word for a person, and one index
  and two keys carry it too. No screen and no code shows these names.

## Objective

Every name a developer reads in the schema or the code says what the data is,
using the dictionary's words. Names nobody reads stay as they are if renaming
them would cost a migration.

## Executive summary

| Item | Recommendation | Migration? | Releases |
|---|---|---|---|
| Program dates (I8) | Rename the dates on the program run, which is where they are moving; leave the program's own copies, which that move deletes | No | 1 |
| Donation bucket "owner" (I7) | Rename the code names; keep the column names | No | 1 |
| "Staff" (I14) | Fix the label the Board sees and the schema notes now. Keep the stored value, as the dictionary already does for other known names, unless the owner wants it renamed | Only if renamed | 1, or 3 if renamed |
| Sign-in "participant" (I3) | Drop. Fix one schema note | No | 0 |

For members and families nothing changes. The Board sees a corrected label on
trusted-adult cards. Developers see corrected names. The cost is three small
pull requests, plus three releases more if the stored value is renamed.

## How a rename reaches the database

- **A code-name rename that keeps the column** (`newName … @map("oldColumn")`)
  changes no table. It needs no migration and is safe while old code drains:
  old and new code read and write the same column. What does change is any JSON
  that carries the field name. A browser tab opened before the deploy reads the
  old key until it reloads.
- **A column, index or constraint rename** is a real migration. A column rename
  breaks old code during the drain, because old code still names the old
  column (deploy rule 3). An index or constraint rename does not break old
  code, but it buys nothing when no one reads the name.
- **An enum value rename** is a real migration, and old code both reads and
  writes the value. Postgres renames a value in place (`ALTER TYPE … RENAME
  VALUE`). Old code still writing the old value is then refused, and old code
  reading the new value meets a value its Prisma client does not list. This
  plan has not tested how Prisma 7 handles an unlisted value on read, so it
  assumes the read fails.

## I8 — program dates

**Fields.** `Program.startAt`, `Program.endAt`, `Program.offSaleAt`, and
`ProgramInstance.startAt`, `ProgramInstance.endAt`. All are `@db.Date`.
`Event.startAt`/`endAt` are real times and keep their names.

**Proposed names.** `startDate`, `endDate`, `offSaleDate`. The schema's other
calendar-day fields are `dateOfBirth`, `memberSince` and
`confirmationDeadline`; none ends in `At`, so `…Date` fits. Alternatives are
in Q2.

**Blast radius.**

| Scope | Size |
|---|---|
| `offSaleAt` | 66 files, 198 uses (16 non-test files, 53 uses) |
| `startAt`/`endAt`, shared with `Event` | 916 uses in 200 files. 194 of those files mention programs, and 99 mention programs but not events |
| Wire | Program API responses carry `startAt`/`endAt`. They are read by the UI, flow tests (4 files, 9 uses), the debug loader (`scripts/debug_loader/gen_programs.py`) and `myActivitySyntheticClassifications.ts` (`ActivityProgram`) |
| `ProgramInstance.startAt`/`endAt` | A few readers: `lib/membership/positionHolders.ts`, `lib/person/merge/execute.ts`, the backfill and its integration tests |

**Why not rename `Program`'s fields.** The program-instance restructure
(`docs/in-design/PROGRAM_INSTANCE_RESTRUCTURE.md`, approved direction) moves the
run dates and `offSaleAt` from `Program` to `ProgramInstance`, then drops the
`Program` copies in its contract step. Renaming the `Program` fields now would
touch about 100–200 files to rename columns that are going away. It would also
need a boundary PR, because `ActivityProgram` in
`myActivitySyntheticClassifications.ts` names the wire key: one boundary PR to
add the new keys, the route PR, then a second boundary PR to remove the old
ones.

**Recommended plan.**

1. Rename `ProgramInstance.startAt`/`endAt` to `startDate`/`endDate` with
   `@map("startAt")`/`@map("endAt")`. No migration and no wire change, since no
   API serves the instance yet. The generated classifications change by a
   rename, not a re-tier, so the boundary-isolation check does not apply. One
   PR, one release.
2. The restructure's later phases read and write the new names. When it adds
   the instance's off-sale column, it names it `offSaleDate`. The column is new,
   so it needs no `@map`.
3. Leave `Program.startAt`/`endAt`/`offSaleAt` alone. The restructure's
   contract step drops them.

**Release order.** One release. Old code never reads the instance dates, and
the column does not change.

**Coordination.** The restructure doc lists the instance columns as
`startAt`/`endAt`/`offSaleAt`. Whichever lands second updates that doc's
column names.

## I7 — the donation library's bucket "owner"

**Fields** (`packages/bulk-donation/prisma/schema.prisma`):

| Model | Field | Column | Holds |
|---|---|---|---|
| `Transaction` | `ownerId` | `owner_id` | the bucket id (`BudgetOwner.id` in checkin) |
| `Transaction` | `ownerAssignedAt` | `owner_assigned_at` | when the bucket was set |
| `Transaction` | `ownerAssignedByUserId` | `owner_assigned_by_user_id` | the person who set it |
| `TransactionCommentRule` | `ownerId` | `owner_id` | the bucket the rule assigns |

In the app, `BudgetOwner.ownerId` is the person who owns a bucket. The same
library already names the bucket `budgetOwnerId` on its in-kind models
(`ManualInKindDonation`, `InKindDonation`) and `capitalBucketId` on in-kind
lines. The income library uses `budgetOwnerId` too.

**Proposed names.** `budgetOwnerId`, `budgetOwnerAssignedAt`,
`budgetOwnerAssignedByUserId`, each keeping its `@map`. This matches the FK
name the library and income already use for the same id. `bucketId` is the
alternative (Q3).

**Blast radius.** 29 files, 146 uses in the library, its tests,
`checkin-app/src/app/donations` and `security/__tests__/donation-strip.test.ts`.
The heaviest are `services/transactionService.ts` (18) and the integration
tests. The host app reads no donation `ownerId` outside tests.
`contract.ts`'s `ownerId` fields belong to the expense library's capital lines,
and `budgetOwners.ts`/the person merge use `BudgetOwner.ownerId`, the human.
Neither is in scope.

**What does not change.**

- **Stored workflow-event payloads.** They keep the key `ownerId`
  (`payload: { ownerId, viaCommentRule }`). Rows already written carry it, and
  renaming it means every reader has to accept both keys for good.
- **UI copy.** Labels such as "Owner" on the comment-rules page are UI copy,
  which the dictionary retires separately. They belong to the UI-copy naming
  work, not here.

**Migration.** None: `@map` keeps every column. The library's generated
classifications change by a rename at the same tier, which is not a re-tier.

**Release order.** One release. The library's routes and pages ship in one
image, so the only mismatch is a tab opened before the deploy. It sends or
reads `ownerId` until it reloads. Finance users are few, and the library holds
no production financial data yet.

**Same pattern elsewhere.** The expense library stores a bucket as `owner_id`
too: `LineItemOwnerApproval.ownerId`, `PartOwnerMap.ownerId` and
`capitalOwnerId` (62 files, 380 uses). Whether that is in scope is Q4.

## I14 — "staff"

**Retired word.** The dictionary: "there is no 'staff'". Its Treehouse Account
entry marks `STAFF_ENTERED` "rename pending".

### Schema notes and the Board's label (no migration)

| Where | Now | Proposed |
|---|---|---|
| `VisitSource` note, `schema.prisma:41` | "LEAD_MARKED = staff asserted presence" | "LEAD_MARKED = the program's leader or a volunteer asserted presence" |
| `ProgramVolunteer`, `:1349` | "Program staff see who else is core on their own program." | "A program's leader and volunteers see who else is core on their own program." |
| `ProgramParticipant.isPaymentPlanRequested`, `:1367–1368` | "program staff, sysadmins and other staff roles see whether a place is paid, never how" | "a program's leader and volunteers, sysadmins and other roles see whether a place is paid, never how" |
| `:1499` | "The session page shows its staff whether attendance is confirmed." | "The session page shows the event's leader and volunteers whether attendance is confirmed." |
| `TrustedAdultCard.tsx:141` | `label(ta.origin)` prints "STAFF ENTERED" | a fixed label per value (wording in Q6) |
| `api/trusted-adults/route.ts:23` | "(STAFF_ENTERED)" in the route's note | follows the value's name |

None of these needs a migration. Schema notes do not reach the database.

### The enum value `TrustedAdultOrigin.STAFF_ENTERED`

**Who sets it.** Only `POST /api/trusted-adults`, when a Board member or
sysadmin adds a trusted adult for another household. That route and
`trusted-adult/service.ts` are the 4 uses. The safety list selects `origin` and
the card prints it. The field is `internal`.

**Proposed name.** Depends on Q6. `BOARD_ENTERED` is not exact, because a
sysadmin can also enter one.

**Release order if it is renamed.** It takes three releases. Each later PR
stays in draft until the earlier one is in production.

| Release | Migration | Code | Why old code is safe in the drain |
|---|---|---|---|
| R1, expand | `ALTER TYPE "TrustedAdultOrigin" ADD VALUE '<new>'` | The enum lists both values. Code still writes `STAFF_ENTERED`, and the label maps both | No row holds the new value yet |
| R2, switch | `UPDATE "TrustedAdult" SET origin = '<new>' WHERE origin = 'STAFF_ENTERED'` | Writes the new value | R1 code reads both. A draining R1 task can still write one `STAFF_ENTERED` row after the update, so R3 repeats it |
| R3, contract | Repeat the update, then swap the type: create the enum without `STAFF_ENTERED`, drop the column default, `ALTER COLUMN … TYPE … USING origin::text::<new type>`, restore the default, drop the old type, rename | The enum lists only the new value | R2 code never writes the old value, and its client reads the new one |

A single `RENAME VALUE` is not safe here. Draining old code would get refused
when adding a trusted adult for another household. The safety list could also
fail for every board-entered row, since the rename converts them all at once.

**Recommendation.** Keep the value. The dictionary already keeps
`PENDING_BG_REVIEW` and `BLOCKED` as known names for the same reason: a rename
reaches the schema and a migration. Here the only reader who sees the value is
the Board, and the label fix covers that. Three releases for one line that
writes the value is poor value. If kept, the dictionary entry changes from
"rename pending" to a kept known name. This is the owner's call (Q5).

### Not in this plan

Two code-only renames from the same dictionary entry need no migration, and
neither touches the schema: `isStaff` in `api/trusted-adults/route.ts:40`, and
`isStaffAccount` in `app/my-household/page.tsx:113` (the dictionary marks
`isTreehouseAccount` as its rename). They go to a follow-up, not to this plan's
PRs.

## I3 — "participant" in the sign-in tables

**Names.** `Account.userId @map("participant_id")`,
`Session.userId @map("participant_id")`, the foreign keys
`Account_participant_id_fkey` and `Session_participant_id_fkey`, and the
raw-SQL partial index `Visit_one_open_per_participant`.

**Recommendation: drop all of it.** Fix only the schema note above the index,
"per participant" → "per person", in the comments PR.

- **The code name cannot change.** `userId` on `Account` and `Session` is the
  field NextAuth's Prisma adapter writes and reads. It is also named in
  `scopeBindings.ts` (`their_own: { field: 'userId' }`), a boundary file. The
  code already reads `userId`, which is the adapter's word, not "participant".
- **The column rename breaks sign-in during the drain.** Old code queries
  `participant_id`. A rename makes every Google sign-in and session read on an
  old task fail until it drains. Doing it safely means a new column, a copy,
  double writes and a later drop, all for a name only migrations show.
- **The key and index names are read by nothing.** No runtime code names them
  (checked: only tests, the partial-index fixture in
  `scripts/__tests__/partial-indexes.test.ts`, and notes). The key names follow
  the column, so renaming one alone makes Prisma's drift check expect a `map:`
  on every relation. Renaming the index changes the fixture and the db-push
  baseline steps in the deploy doc, and nobody gains a clearer name.

## PR split

| PR | Contents | Migration | Waits on |
|---|---|---|---|
| A | I14 schema notes, the trusted-adult label, the I3 index note, and the dictionary entry for `STAFF_ENTERED` | No | Q5, Q6, Q7 |
| B | I7: library field renames with `@map`, tests, and the library's generated classifications | No | Q3, Q4 |
| C | I8: `ProgramInstance` date renames with `@map`, readers and tests | No | Q1, Q2 |
| D, E, F | I14 enum R1, R2 and R3, each a release apart. Only if Q5 says rename | Yes | Q5, Q6; each is draft until the one before is in production |
| (expense) | The expense library's bucket `owner_id` fields, as PR B's pattern, in a separate PR. Only if Q4 says so | No | Q4 |

A, B and C are independent and can land in any order or in the same release.
Each runs `safe-refactor-sweep`. D–F also run `migration-safety`, hand-write
their SQL and wrap it in `BEGIN;`/`COMMIT;`. `ALTER TYPE … ADD VALUE` may run
inside a transaction on Postgres 12+, as long as nothing in that transaction
uses the new value.

## Open questions

| # | Question | Examples | Recommendation |
|---|---|---|---|
| Q1 | I8: rename the dates only on `ProgramInstance` (and have the restructure name its new off-sale column right), or also rename `Program`'s fields now? | **Instance only:** PR C touches a few files. `Program.startAt` keeps its name until the restructure drops it. **Both:** about 100–200 files, a wire change on every program API, and two boundary PRs around a route PR, all for columns that are going away | Instance only |
| Q2 | I8: what are the date names? | `startDate` / `endDate` / `offSaleDate` (like `dateOfBirth`); `startsOn` / `endsOn` / `offSaleOn`; `startDay` / `endDay` / `offSaleDay` | `startDate` / `endDate` / `offSaleDate` |
| Q3 | I7: what is the library's bucket field called? | `budgetOwnerId` (as on the same library's in-kind models and in income); `bucketId` (the dictionary's word, as in `capitalBucketId`) | `budgetOwnerId`, with `budgetOwnerAssignedAt` and `budgetOwnerAssignedByUserId` |
| Q4 | I7: does the expense library's bucket `owner_id` (`LineItemOwnerApproval.ownerId`, `PartOwnerMap.ownerId`, `capitalOwnerId`; 62 files, 380 uses) get the same rename? | **Yes, its own PR after B.** **Yes, in B.** **No**, leave expense as it is | Yes, its own PR after B |
| Q5 | I14: rename the stored value `STAFF_ENTERED`, or keep it as a known name and fix only what the Board reads? | **Keep:** PR A only. The dictionary entry reads like the `BLOCKED` one: kept, because a rename reaches the schema and a migration. **Rename:** PR A plus three releases (D–F) | Keep |
| Q6 | I14: what is the word for a trusted adult entered for a household by the Board or a sysadmin? It is the label the Board sees, and the value's name if Q5 says rename | Label "Entered by the Board" / value `BOARD_ENTERED`. Label "Entered for the household" / value `ENTERED_FOR_HOUSEHOLD`. Label "Entered on the family's behalf" / value `ENTERED_ON_BEHALF`. The other value's label: "Disclosed by the family" | "Entered for the household" / `ENTERED_FOR_HOUSEHOLD`. It is exact for both the Board and sysadmins, and "admin" is an unresolved word |
| Q7 | I3: drop the sign-in column, key and index renames, keeping only the "per person" note fix? | **Drop:** no migration, nothing changes for anyone. **Rename the index and keys only:** two migrations' worth of names, a fixture update and `map:` on two relations. **Full column rename:** add, copy, dual-write and drop across releases, with the adapter field still `userId` | Drop |

## Appendix — provenance

Findings I3, I7, I8 and I14 of the architectural review, checked against
`origin/main` on 2026-11-30. Counts come from `git grep` on that tree, with
migrations excluded.
