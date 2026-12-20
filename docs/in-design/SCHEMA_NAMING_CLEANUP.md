# Schema naming cleanup

A plan for four naming findings that reach the database schema. Nothing here is
built yet. The owner's decisions are recorded under each item and in the
decision table at the end.

## Problem

Some names in the database say something other than what the data is, so a
reader of the code gets the wrong idea:

- **Program dates look like moments.** A program's start, end and off-sale
  dates are calendar days, but they carry the naming the app uses for an exact
  time of day. An event's start and end really are times, and the two look
  identical. Someone handling a program date can treat it as a time and shift it
  by a time zone.
- **A budget bucket is called "owner" in the finance libraries.** The donation
  and expense libraries record which bucket a line is booked to under the name
  "owner". In the main app, "owner" on a bucket means the person who owns its
  budget. The same word holds a bucket in one place and a person in another.
- **A retired word survives.** The Treehouse has no staff, but one kind of
  trusted-adult record is named "staff entered", and several schema notes still
  say "staff".
- **The sign-in tables still say "participant".** Two sign-in tables keep a
  column named after "participant", the old word for a person. One index and
  two keys carry it too. No screen and no code shows these names.

## Objective

Every name a developer reads in the schema or the code says what the data is,
using the dictionary's words. Names nobody reads stay as they are, and where one
might mislead, a schema note says what it holds.

## Executive summary

| Item | Decision | Migration? | Releases |
|---|---|---|---|
| Program dates | Rename the dates on the program run (`ProgramInstance`), which is where they are moving. The program's own copies keep their names until the restructure drops them | No | 1 |
| Bucket "owner" | Rename the code names in the donation library, then in the expense library; keep the column names | No | 1 each |
| "Staff" | Fix the schema notes. Remove the path that writes `STAFF_ENTERED`; the value stays in the enum with no writer | No | 1 |
| Sign-in "participant" | No rename. A schema note on each column says what it holds | No | 1 |

For members and families nothing changes. A household could only ever name its
own trusted adults through a screen. After this, the API agrees: the Board and
sysadmins lose an entry path that no screen used. Developers see corrected
names. The cost is five small pull requests and no migration.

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
  writes the value. This plan renames none.

## Program dates

**Fields.** `ProgramInstance.startAt` and `ProgramInstance.endAt`, both
`@db.Date`. `Event.startAt`/`endAt` are real times and keep their names.
`Program.startAt`/`endAt`/`offSaleAt` keep theirs too.

**New names.** `startDate`, `endDate`, and `offSaleDate` for the instance's
off-sale column when the restructure adds it. They match the schema's other
calendar-day fields: `dateOfBirth`, `memberSince` and `confirmationDeadline`.

**Plan.**

1. Rename `ProgramInstance.startAt`/`endAt` to `startDate`/`endDate` with
   `@map("startAt")`/`@map("endAt")`. No migration and no wire change, since no
   API serves the instance yet. The generated classifications change by a
   rename, not a re-tier, so the boundary-isolation check does not apply.
2. The program-instance restructure
   (`docs/in-design/PROGRAM_INSTANCE_RESTRUCTURE.md`) reads and writes the new
   names in its later phases. When it adds the instance's off-sale column, it
   names it `offSaleDate`. The column is new, so it needs no `@map`.
3. `Program.startAt`/`endAt`/`offSaleAt` stay as they are. The restructure's
   contract step drops them, in a `vX.Y.0` release.

**Blast radius.** A few readers: `lib/membership/positionHolders.ts`, the instance
backfill and its integration tests.

**Release order.** One release. Old code never reads the instance dates, and
the columns do not change.

**Coordination.** The restructure doc lists the instance columns as
`startAt`/`endAt`/`offSaleAt`. Whichever lands second updates that doc's
column names.

## The bucket "owner" in the finance libraries

### Donation library (`packages/bulk-donation`)

| Model | Field → new name | Column (kept) | Holds |
|---|---|---|---|
| `Transaction` | `ownerId` → `budgetOwnerId` | `owner_id` | the bucket id (`BudgetOwner.id` in checkin) |
| `Transaction` | `ownerAssignedAt` → `budgetOwnerAssignedAt` | `owner_assigned_at` | when the bucket was set |
| `Transaction` | `ownerAssignedByUserId` → `budgetOwnerAssignedByUserId` | `owner_assigned_by_user_id` | the person who set it |
| `TransactionCommentRule` | `ownerId` → `budgetOwnerId` | `owner_id` | the bucket the rule assigns |

`budgetOwnerId` is the name the same library already uses on its in-kind
models (`InKindDonation`, `ManualInKindDonation`), and the name the income
library uses for the same id.

**Blast radius.** 29 files, 146 uses in the library, its tests,
`checkin-app/src/app/donations` and `security/__tests__/donation-strip.test.ts`.
The heaviest are `services/transactionService.ts` (18) and the integration
tests. The host app reads no donation `ownerId` outside tests. Out of scope:
the `ownerId` fields in `contract.ts`, which belong to the expense library's
capital lines, and `BudgetOwner.ownerId` (the human) in `budgetOwners.ts` and
the person merge.

### Expense library (`packages/expense`)

The same rename, in its own PR after the donation one. It covers
`LineItemOwnerApproval.ownerId`, `PartOwnerMap.ownerId` and `capitalOwnerId`:
62 files, 380 uses. The new names follow the donation library's pattern
(`budgetOwnerId`, `capitalBudgetOwnerId`), each keeping its `@map`. That PR
re-checks the field list against `main`.

### Both libraries

- **No migration.** `@map` keeps every column. Each library's generated
  classifications change by a rename at the same tier, which is not a re-tier.
- **New workflow-event payloads use the key `budgetOwnerId`**
  (`payload: { budgetOwnerId, viaCommentRule }`), by owner ruling. Rows already
  written in dev and local carry `ownerId`; no code reads the key back, and
  production holds no finance data. A future reader accepts both keys.
- **UI copy is not in scope.** Labels such as "Owner" on the comment-rules page
  belong to the UI-copy naming work.
- **Release order.** One release each. A library's routes and pages ship in one
  image, so the only mismatch is a tab opened before the deploy: it sends or
  reads the old key until it reloads. Finance users are few, and the libraries
  hold no production financial data yet.

## "Staff"

**Retired word.** The dictionary says "there is no 'staff'".

### Schema notes (no migration)

| Where | Now | New |
|---|---|---|
| `VisitSource` note, `schema.prisma:41` | "LEAD_MARKED = staff asserted presence" | "LEAD_MARKED = the program's leader or a volunteer asserted presence" |
| `ProgramVolunteer`, `:1349` | "Program staff see who else is core on their own program." | "A program's leader and volunteers see who else is core on their own program." |
| `ProgramParticipant.isPaymentPlanRequested`, `:1367–1368` | "program staff, sysadmins and other staff roles see whether a place is paid, never how" | "a program's leader and volunteers, sysadmins and other roles see whether a place is paid, never how" |
| `:1499` | "The session page shows its staff whether attendance is confirmed." | "The session page shows the event's leader and volunteers whether attendance is confirmed." |

### The `STAFF_ENTERED` value: no writer, no rename

**Decision.** `POST /api/trusted-adults` stops accepting a `householdId` for
another household. A household names only its own trusted adults. No screen
used the cross-household path and no rule asks for it.
`TrustedAdultOrigin.STAFF_ENTERED` stays in the enum, because rows may already
hold it, but nothing writes it any more. There is no rename and no migration.

**The route change.**

- `api/trusted-adults/route.ts` drops the Board/sysadmin branch and its
  `isStaff` local. It always discloses for `auth.user.householdId` with origin
  `SELF_DISCLOSED`. It still reads `householdId` from the body, but only to
  refuse any value other than the caller's own household with 403, as it does
  for a non-Board caller today.
  The route's note says the household discloses for itself.
- `trusted-adult/service.ts`: the `origin` input narrows to
  `"SELF_DISCLOSED"`, or is removed so the service always writes the default.
- The route's tests drop the cross-household case and gain one asserting the
  403.
- The route is served through `withAuth` and has no registry entry, so this is
  an app change, not a boundary change.

**Release order.** One release. Old code in the drain may still write
`STAFF_ENTERED` through the old branch. The enum keeps the value, so that write
succeeds, and the row is no different from one written before the deploy.

**Dictionary.** The Treehouse Account entry in `docs/VOCABULARY.md` stops
marking `STAFF_ENTERED` "rename pending". It lists it as a kept known name with
no writer: old rows carry it, and nothing sets it. This lands in the route PR,
so the entry is true when it merges.

**The card's label.** The trusted-adult card keeps printing the raw origin
("STAFF ENTERED") for now. Two pieces of work outside this plan follow:

1. A temporary PR shows origin on the Pickup List's approved rows, so the owner
   can check production for such rows.
2. Once the owner has looked, a follow-up drops the label.

### Not in this plan

`isStaffAccount` in `app/my-household/page.tsx:113` is a code-only rename that
the dictionary marks as `isTreehouseAccount`. It touches no schema and goes to a
follow-up.

## "Participant" in the sign-in tables

**Decision.** No column, key or index rename. The names
`Account.userId @map("participant_id")`, `Session.userId @map("participant_id")`,
`Account_participant_id_fkey`, `Session_participant_id_fkey` and
`Visit_one_open_per_participant` stay.

**Schema notes.**

- On `Account.userId` and `Session.userId`:
  `/// The column is named participant_id; it holds the Person id.`
- Above the partial index: "per participant" becomes "per person".

**Why no rename.**

- `userId` on `Account` and `Session` is the field NextAuth's Prisma adapter
  writes and reads. It is also named in `scopeBindings.ts`, a boundary file.
- A column rename breaks sign-in during the drain, because old code queries
  `participant_id`.
- No runtime code reads the key or index names. The key names follow the
  column, so renaming one alone needs a `map:` on every relation. Renaming the
  index means changing the partial-index fixture and the db-push baseline steps
  in the deploy doc, for no reader's benefit.

## PR split

| PR | Contents | Migration | Order |
|---|---|---|---|
| A | Schema notes: the four "staff" notes, the sign-in notes on `Account.userId` and `Session.userId`, and the index note | No | Any time |
| B | Trusted-adult route: remove the cross-household path, narrow the service's `origin`, update tests and the dictionary entry | No | Any time |
| C | Program dates: `ProgramInstance` date renames with `@map`, readers and tests | No | Any time |
| D | Bucket "owner", donation library: field renames with `@map`, tests, generated classifications | No | Any time |
| E | Bucket "owner", expense library: the same rename | No | After D merges |

A to D are independent and can land in any order or in the same release. B is
a behaviour change and is kept apart from the comment-only PR A so it is
reviewed on its own. C, D and E run `safe-refactor-sweep`. None adds a
migration.

The Pickup List origin PR and the label removal that follows it belong to the
owner's prod check, not to this plan.

## Decisions

| # | Question | Decision |
|---|---|---|
| Q1 | Program dates: rename the dates only on `ProgramInstance`, or also on `Program`? | Instance only. `Program`'s fields keep their names until the restructure drops them |
| Q2 | Program dates: the date names | `startDate` / `endDate` / `offSaleDate` |
| Q3 | Bucket "owner": the donation library's bucket field names | `budgetOwnerId`, `budgetOwnerAssignedAt`, `budgetOwnerAssignedByUserId` |
| Q4 | Bucket "owner": does the expense library get the same rename? | Yes, in its own PR after the donation library's |
| Q5 | "Staff": rename `STAFF_ENTERED` or keep it? | Superseded. The cross-household entry path is removed from `POST /api/trusted-adults`. `STAFF_ENTERED` stays in the enum with no writer. No rename, no migration |
| Q6 | "Staff": the label wording | No new wording. The card keeps the raw label until the owner's prod check is done; a follow-up then drops it |
| Q7 | Sign-in tables: rename the sign-in column, keys or index? | No rename. A schema note on `Account.userId` and `Session.userId` says the column is `participant_id` and holds the Person id |

## Appendix — provenance

The four findings, checked against
`origin/main` on 2026-11-30. Counts come from `git grep` on that tree, with
migrations excluded.
