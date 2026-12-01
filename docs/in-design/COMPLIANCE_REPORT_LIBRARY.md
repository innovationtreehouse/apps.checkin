# Compliance report: move the rules out of the route

## Problem

The Board's membership compliance report decides, for every household and
person, what is owed: a background check, an individual agreement, a cleared
application. All of that policy, and the Prisma queries behind it, sit in one
482-line route body, `checkin-app/src/app/api/membership-audit/compliance/route.ts`
(architectural-review finding A10). A rule there can only be tested through
HTTP: the route test mocks seven Prisma models to get past the policy, and six
integration suites mint a session and call `GET` to check one list each.

Objective: the report's rules live in `checkin-app/src/lib/membership/compliance/`
as functions that take a database client and the org's day, testable without a
request. The route keeps parsing, auth and the response envelope.

Outcome: the same response, byte for byte, from a route under 40 lines. No
behaviour change, no field change, no boundary PR.

## 1. What the route does today

`complianceAnswer(req)` reads the org day and `BoardSettings`, then builds ten
lists:

| # | List | Rule | Queries |
|---|---|---|---|
| 1 | `households[].reasons` STALE_BG | ACTIVE household whose checks fail `householdQualifies` at the start of its paid year (live year if none). Policy-gated | `orgMembership.findMany`, `householdCheckStandings` per household |
| 2 | REVOKED / DENIED | membership status | `orgMembership.findMany` |
| 3 | STUCK_BG_CLEARANCE | process parked at PENDING_BG_CLEARANCE | `orgMembershipProcess.findMany` |
| 4 | `peopleNeedingBgCheck`, `peopleMissingDob` | check-obligated person judged at the start of the latest year they serve (`personBgVerdict`). Policy-gated | `person.findMany` (`bgObligatedWhere`) |
| 4b | `peopleWithDisputedCheck` | own check review disputed | `orgMembershipProcess.findMany`, `loadCheckReviews`, `person.findMany` |
| 4c | `positionHolders` | already a library call, `positionHolders()` | — |
| 5 | `blanketStamped` | household clearance with no per-adult subject where more than one lead carries the clearance day; consent actor from the audit log | `orgMembershipProcess.findMany`, `auditLog.findMany` |
| 6 | `mergeInheritedBgChecks` | survivor whose check date matches a merged-away record's snapshot; in a chain, name the record that cleared | `person.findMany`, `auditLog.findMany` |
| 7 | `peopleAwaitingAgreement`, `peopleFreeTimeWithoutAgreement` | open PERSON_AGREEMENT; adult non-lead with a free-time visit this membership year and no agreement | `orgMembershipProcess.findMany`, `visit.findMany` |
| — | `upcomingLapses` | already a library call, `upcomingCheckLapses()` | — |

Lists 1–3 feed a `householdId → reasons` map, then one `household.findMany`
shapes the household rows.

## 2. Where each rule moves

One folder, `checkin-app/src/lib/membership/compliance/`, beside the helpers it
already calls (`checkStanding`, `personBgCheck`, `positionHolders`,
`upcomingCheckLapses`). Every query function takes `db: DbClient` first, as
`positionHolders` does, so an integration test passes its own client and a
transaction works unchanged.

**`policy.ts`** — the inputs every list shares.

```ts
export type CompliancePolicy = {
    today: Date;                      // the org's calendar day
    boundary: Date | null;            // BoardSettings.orgMembershipYearBoundary
    bgRecheckMonths: number | null;   // BoardSettings.bgRecheckMonths
    liveYear: number | null;          // liveMembershipYear(boundary, today)
    checkPolicySet: boolean;          // isRecheckPolicySet(months) && boundary && liveYear !== null
};
export async function loadCompliancePolicy(db: DbClient, today: Date): Promise<CompliancePolicy>;
```

`checkPolicySet` names the gate the route repeats three times today (lists 1, 4
and 4c).

**`households.ts`** — lists 1–3 and the household rows.

```ts
export type HouseholdReason = "STALE_BG" | "REVOKED" | "DENIED" | "STUCK_BG_CLEARANCE";
export async function staleCheckHouseholds(db: DbClient, policy: CompliancePolicy): Promise<number[]>;
export async function revokedOrDeniedHouseholds(db: DbClient): Promise<{ householdId: number; status: "REVOKED" | "DENIED" }[]>;
export async function stuckAtClearanceHouseholds(db: DbClient): Promise<number[]>;
export async function householdReasons(db: DbClient, policy: CompliancePolicy): Promise<Map<number, Set<HouseholdReason>>>;
export async function complianceHouseholds(db: DbClient, reasons: Map<number, Set<HouseholdReason>>): Promise<ComplianceHouseholdRow[]>;
export function latestLeadCheck(leads: { lastBackgroundCheck: Date | null }[]): Date | null;   // pure
```

**`people.ts`** — lists 4 and 4b.

```ts
export type CompliancePersonRow = { personId: number; name: string; householdId: number;
    programId: number | null; programName: string | null; reason: string };
export async function peopleOwingCheck(db: DbClient, policy: CompliancePolicy):
    Promise<{ needingCheck: CompliancePersonRow[]; missingDob: CompliancePersonRow[] }>;
export function servedYear(p: ObligatedPerson, liveYear: number): number;              // pure: latest program year, or the live year for a bucket place or role
export function contextProgram(p: ObligatedPerson): { id: number; name: string } | null; // pure: first attachment across the four roles
export async function peopleWithDisputedCheck(db: DbClient): Promise<CompliancePersonRow[]>;
```

**`agreements.ts`** — list 7.

```ts
export async function peopleAwaitingAgreement(db: DbClient): Promise<CompliancePersonRow[]>;
export async function peopleFreeTimeWithoutAgreement(db: DbClient, policy: CompliancePolicy):
    Promise<(CompliancePersonRow & { lastVisitAt: string })[]>;
export function latestAdultFreeVisits<V extends FreeTimeVisit>(visits: V[], today: Date): V[];  // pure: newest visit per adult
```

**`unnamedChecks.ts`** — lists 5 and 6, the check dates that trace to no named
person.

```ts
export async function blanketStampedChecks(db: DbClient, since: Date | null): Promise<ComplianceBlanketStampRow[]>;
export function stampedLeads(process: ClearedProcess): StampedLead[];                  // pure: leads whose check day equals the clearance day
export function isBlanketStamp(process: ClearedProcess, stamped: StampedLead[]): boolean; // pure: >1 stamped, no subject-named attestation
export async function mergeInheritedChecks(db: DbClient): Promise<ComplianceMergeInheritedRow[]>;
export function mergeSourceIdentities(s: MergeSurvivor): MergeSource[];                // pure, moved as is
export function pickMergeSource(matches: MergeSource[], clearedIds: Set<number>): MergeSource | undefined; // pure
```

**`report.ts`** — the assembly.

```ts
export type ComplianceReport = { households; peopleNeedingBgCheck; peopleMissingDob;
    peopleWithDisputedCheck; positionHolders; upcomingLapses; blanketStamped;
    mergeInheritedBgChecks; peopleAwaitingAgreement; peopleFreeTimeWithoutAgreement };
export async function complianceReport(db: DbClient, input: { today: Date; bgClearedSince: Date | null }): Promise<ComplianceReport>;
```

It loads the policy once, calls each list, keeps the early return that skips
the household query when no household has a reason, and calls the existing
`positionHolders` and `upcomingCheckLapses` as the route does now.
`upcomingCheckLapses` reads the `prisma` singleton rather than `db`; giving it a
`db` parameter is outside this change.

The `CompliancePolicy`-gated lists keep today's order of checks: a list the
policy skips runs no query.

## 3. What stays in the route

```ts
export const GET = handler("GET /api/membership-audit/compliance", async ({ req }) => {
    try {
        const today = await orgToday(new Date());
        const bgClearedSince = parseDayParam(new URL(req.url).searchParams.get("bgClearedSince"));
        return { CompliancePage: await complianceReport(prisma, { today, bgClearedSince }) };
    } catch (error) {
        await logBackendError(error, "GET /api/membership-audit/compliance");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});
```

- **Parse**: `bgClearedSince`, an unparseable value read as absent, as today.
- **Auth**: unchanged, `handler()` and its registry entry.
- **Clock**: the org day is resolved once in the route and passed down, so the
  library never reads the wall clock and a test pins the day by argument.
- **Envelope and errors**: the `{ CompliancePage }` bag, the logged 500.

The long JSDoc above `GET` describing each list moves to `report.ts` and the
module that owns each rule, trimmed to what the code below it does
(`docs/comment-rules.md`).

## 4. Response shape: no boundary PR

The route returns the same `CompliancePage` bag with the same ten keys and the
same row fields, built by the same expressions. No registry entry, synthetic
classification, `@sensitivity` tag, scope binding or `middleware.ts` changes.
The route file stays a registered `handler()` route, and route files are app
code to the boundary-isolation check. So this is an app-only PR.

If Q1 is answered (b), the shape still does not change: only where the ISO
strings and name fallbacks are written moves.

## 5. Sequencing with #3894 and #4050

- **#3894** (membership year release 1, draft, 88 files) changes this route in
  three hunks, all in list 7 plus one import line: `peopleAwaitingAgreement`
  gains `agreementYear`, and the free-time list counts an agreement only when
  it was signed for the household's latest paid year
  (`householdsLatestPaidYears`, `signedFor`). About 30 lines, but every one of
  them sits in code this change moves.
- **#4050** (boundary, open) declares `agreementYear` and `awaitingPaymentYear`
  in `src/security/`. It touches no file this change touches, and this change
  adds no field, so the two do not interact. Once #3894 merges, the moved
  `peopleAwaitingAgreement` carries `agreementYear` with the rest.

See Q2 for the order.

## 6. Test plan

**Library unit tests** (Jest, no database), `src/lib/membership/compliance/__tests__/`:

- The pure functions, one table each: `servedYear` (program years only, a
  role holder with no program, both — the max wins), `contextProgram` order,
  `latestLeadCheck`, `stampedLeads` across a UTC-day edge (a 23:30 clearance and
  a `@db.Date` stamp), `isBlanketStamp` (one lead, a subject-named attestation),
  `mergeSourceIdentities` with a null snapshot, `pickMergeSource` for a chain
  with and without a cleared record, `latestAdultFreeVisits` with a minor and a
  repeat visitor.
- `loadCompliancePolicy`: each half of the policy unset gives
  `checkPolicySet: false`.
- `complianceReport` with a fake `db`: an unset policy runs none of the gated
  queries; no household reasons skips `household.findMany`.

**Library integration tests** (real Postgres), `src/lib/__tests__/complianceReport.integration.test.ts`:
one case per list, calling the module function with the test client and a
fixed `today`, no session. Which existing suites move here is Q3.

**Route test** (`compliance/__tests__/route.test.ts`): mocks `complianceReport`
alone and keeps its four jobs — board and sysadmin receive every field through
the stripper (a fixture report in, the same bag out), a caller outside the gate
gets 401/403 with `complianceReport` never called, a throw logs and answers
500 — plus `bgClearedSince`: a valid day, a garbage value and none reach
`complianceReport` as a `Date`, `null` and `null`.

**Proof of no behaviour change**: the six integration suites that call `GET`
(`membershipComplianceAPI`, `positionHoldersComplianceAPI`,
`personAgreementComplianceAPI`, `personBgComplianceAPI`, `bgPerAdultSubject`,
`personBgManualSubmit`, 44 cases) pass unedited before and after the move.
They run in CI; locally, `npm run test:affected`.

## Open questions

### Q1. Who writes the display form of a row?

Rows today mix the rule's answer with display: `name || "Person #12"`,
`householdName || "Household #4"`, `bgClearedAt.toISOString()`.

- (a) **The library returns the rows as the route returns them now.** The
  route is a pass-through. Example: `peopleWithDisputedCheck(db)` returns
  `{ personId: 12, name: "Person #12", … }`. One move, nothing re-typed; the
  library row types and the registry's `Compliance*` shapes are the same thing.
- (b) **The library returns facts, the route formats.** Example: the library
  returns `{ personId: 12, name: null, bgClearedAt: Date }`, and a
  `toCompliancePage(report)` in the route writes `"Person #12"` and the ISO
  string. The route keeps all "response shaping", as A10 describes it, but every
  row type exists twice and the move gains a mapping layer.

Recommendation: (a). The fallbacks are part of what the Board reads as the
report, and the integration suites already pin them.

### Q2. When does this land relative to #3894?

- (a) **Wait for #3894 to merge**, then move all ten lists in one PR. #3894's
  author re-homes nothing; this change picks up `agreementYear` and the
  paid-year rule as they merged. Cost: A10's route stays as is until release 1
  is out of draft, which depends on its open owner choices.
- (b) **Move now, all lists.** #3894 then rebases its list-7 hunks into
  `agreements.ts`, inside a draft that already carries four choices for the
  owner. Its review threads point at lines that no longer exist.
- (c) **Move now, all but list 7.** The route keeps the agreement block until
  #3894 merges, then a second PR moves it. #3894 conflicts only on the import
  block. Cost: two PRs, and an interim route that is half moved.

Recommendation: (a). The overlap is small in lines but sits entirely in moved
code, and (b) puts the cost on a large draft under review.

### Q3. Do the six route-level integration suites move to the library?

- (a) **Leave them calling `GET` in this PR; re-point them in a follow-up.**
  Unedited suites passing is the cleanest proof the move changed nothing. The
  follow-up turns each list's cases into library calls (no session minting) and
  keeps one end-to-end case per list at the route.
- (b) **Re-point them in this PR.** One PR, and the library is tested at its
  own level from the start, but the proof of no change rests on edited tests.
- (c) **Leave them at the route for good**, and add library integration tests
  only for what they miss.

Recommendation: (a).
