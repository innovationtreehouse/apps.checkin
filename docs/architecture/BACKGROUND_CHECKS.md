# Background checks

How background checks and their records work: where a clearance is stored, what
records it leaves, and how those records survive changes to the person they
describe. The terms used here (review, attest, clearance) are defined in
[VOCABULARY.md](../VOCABULARY.md#background-check). This file starts with one
note and grows as more of the area is written down.

---

## How a clearance is recorded

A clearance shows in two fields: the person's check date,
`Person.lastBackgroundCheck` (a bare date), and an application's `bgClearedAt`.
Different paths write them, and each leaves a different audit row.

**A person's check review clears.** A check review is a `PERSON_BG` application
(`OrgMembershipProcess`). Its second approving attestation runs
`clearBackgroundCheck` in `checkin-app/src/lib/membership/review.ts`, which
writes three things in one transaction:

- `Person.lastBackgroundCheck` on the subject, the organization's calendar day;
- `bgClearedAt` on the application, the moment itself;
- an `AuditLog` row on the application (`tableName` `OrgMembershipProcess`,
  `affectedEntityId` the application's id), whose `newData` carries
  `bgCleared: true` and the `subjectPersonId` it cleared.

This is the only path that writes a check date from a check. Some stored dates are
the clearance's UTC day instead, a day later for an evening clearance, so the
Compliance page's blanket-stamp list (`stampedLeads` in
`checkin-app/src/lib/membership/compliance/unnamedChecks.ts`) matches either day.

**Two reviewers reject the check.** A review stays open after one rejection, so a
second reviewer from another household can decide it. `rejectionState` in
`checkin-app/src/lib/membership/rules/checkReview.ts` reads the decisions:

| Decisions | State | What moves it on |
|---|---|---|
| one rejection | `waiting` | a second reviewer, the rejector changing to approve, or a Board reset |
| one of each | `split` | a Board reset, or the rejector changing to approve |
| two rejections | `decided` | a Board reset only |

The status is `BLOCKED` in all three. The second rejection sets the person's
`lastBackgroundCheck` to null in the same transaction. Its audit row, on the review,
has `newData.action` "second rejection" with both decisions, and the ended date in
`oldData`. A Board reset or a wrong-person close gives that date back, and so does
removing one of the two decisions. The review stays open, so no sweep opens a new
one for that person. A merge is refused when it would leave them a check date.

**A household application qualifies on its leads' check dates.** An `INITIAL` or
`RENEWAL` application clears when one lead's check date is valid for its year and no
review the household asked for still names nobody; this is how a renewal clears on a
still-valid prior check. A rejection moves no application and ends no payment-plan
request. Two rejections end the person's date, and the household then waits for a
check like any other. An application already `BLOCKED` by a check review stays there
until every review its audit row names is no longer `BLOCKED`, then resumes. The household settle in
`checkin-app/src/lib/membership/settleHouseholdBg.ts` stamps `bgClearedAt` on the
application and writes nothing on any `Person`. Its audit row is on the
application too (`tableName` `OrgMembershipProcess`, `affectedEntityId` the
application's id, `secondaryAffectedEntity` the household's id), written by
`system:membership-bg-settle`. Its `newData` carries `bgCleared: true` and a
`reason` instead of a `subjectPersonId`, plus the settle's `trigger` when it had
one; a settle after a merge records `{ kind: "merge", personMergeId }`. The
settle runs after intake, the start of a renewal, a check review, a payment, a
merge and other membership events. Its row says which application cleared, not
whose check it relied on: that is the household's people's check dates, each
written by one of the other paths here.

**A person merge carries a date.** A merge sets the survivor's
`lastBackgroundCheck` to the newer of the two records' dates, and writes no
clearance audit row. The next section traces such a date.

**Dev fixtures.** On a dev or local instance, the seed and the dev dashboard's
macros (`checkin-app/src/lib/dev/seed-helpers.ts`) set `lastBackgroundCheck`
directly, with no clearance audit row.

## Where a merged check date came from

When a person merge carries a newer background-check date onto the surviving
record, the record of where that date came from is the application's audit row
together with the person-merge archive. The person record keeps no link back to
the application that cleared the check.

A merge always keeps the newer of the two `lastBackgroundCheck` dates
(`carriedComplianceDate` in `checkin-app/src/lib/person/merge/plan.ts`). The
transaction in `merge/execute.ts` then repoints the merged-away person's
applications to the survivor, writes a `PersonMerge` archive row, and deletes the
merged-away `Person`. So, after the merge:

- the application that cleared the check names the survivor as its subject;
- its clearance audit row still names the merged-away person's id, as it stood
  when the check cleared;
- the `PersonMerge` row maps that id (`fromId`) to the survivor (`toId`), and its
  `snapshot` keeps the merged-away record's own `lastBackgroundCheck`.

To trace a survivor's carried date, look at each `PersonMerge` row with that
survivor as `toId` whose snapshot holds the date. There can be more than one: a
merge repoints earlier `PersonMerge` rows to its survivor (`merge/execute.ts`), so
if A merged into B and then B into C, both rows name C as `toId` and both
snapshots hold A's date. Follow the one whose `fromId` has a clearance audit row,
the row whose `subjectPersonId` is that `fromId`. The Board need not find these
rows by hand: the Compliance page's "Background-check dates inherited from a
merge" list (`mergeInheritedBgChecks` in
`checkin-app/src/app/api/membership-audit/compliance/route.ts`) shows each
survivor whose date matches a merged record's snapshot, and names one such
record. The merge's own audit row (`tableName` `Person`, written when a person
ran the merge) records both records' dates before the merge as well, but it
names no application.
