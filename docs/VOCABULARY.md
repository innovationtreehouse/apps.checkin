# Canonical Vocabulary

The one place that defines what each domain word means in this codebase — people,
roles, money, tools, attendance, entities. It is built on **relationships, not
loose nouns**: a person is named by *which relationship you are viewing them
through*. The same human legitimately carries several names at once — a kid is a
**household member** on the household screen and a **participant** on a program
screen. That is not a collision to "fix"; it is the model working as intended.

Terms are **product-owner decided**. Where the code hasn't caught up yet an entry
is marked *(rename pending)*; open follow-ups are tracked under issue #1322.
How to apply these words in code is in
[conventions.md](conventions.md).

## The core rule

**Never a bare `member` / `Member` / `Membership` — in code OR UI.** It is always
qualified by the relationship's target: **Org** or **Household**. A screen or
identifier that just says "member" is a bug against this dictionary.

The same goes for a bare **"blocked"**: name what holds it. See
[Household and application states](#household-and-application-states).

## The relationships

| Concept | Relationship | UI word | Code identifier | Model / table | Path |
|---|---|---|---|---|---|
| **Person** | the human (any human: volunteer, youth, lead, enrollee) | name / "person" | `person` | **`Person`** (the umbrella person model) | — |
| **Org Membership (A)** | Person/household ↔ **Organization** | **"Treehouse Member"** | `isActiveOrgMember`, `orgMember…` | `OrgMembership` | `/api/shop/org-members` |
| **Household** | grouping of people | "household" (warm: "family") | `household` | `Household` | `/api/household` |
| **Household Membership (B)** | Person ↔ **Household** | "household member" | `householdMember` | `householdId` FK + `Person.isHouseholdLead` (lead variant) | `/api/household/member` |
| **Program relationship** | Person ↔ **Program** | **"participant"** | `programParticipant` | `ProgramParticipant` | — |

Rules (the no-bare-member rule above applies throughout):
1. **`participant` means ONLY a program enrollee** (`ProgramParticipant` / the Program relationship). It is NOT the person model and NOT a generic word for "any person." The umbrella person model is **`Person`**. **Admin and volunteers are never "participants."**
2. **Anything showing MIXED people uses the umbrella, not "participant."** A screen or API listing volunteers/youth/leads together is `Person`/"person"/"people", or an explicit role bucket — never "participants".
3. **A person carries multiple relationship-names at once.** Same human, different relationship on different screens (household member here, program participant there, Treehouse Member elsewhere). Do not "reconcile" these into one word.
4. **The `/api/household/member` route stays put.** The `/household/` path segment already qualifies "member" as the household relationship — do NOT move it to `/participant`.
5. **`participantProjection.ts` / `HOUSEHOLD_PEER_SELECT` project a Person row** — the enrollee sense they are NOT; they rename *with* the model (→ person projection).

## People — sub-classifications

*What kind of person*, independent of which relationship you're viewing:

| Term | Meaning | Code | Copy |
|---|---|---|---|
| **Adult** | 18 or older (policy); normally derived from `dateOfBirth` | — | "adult" |
| **Declared Adult** | self-asserted **"25+"** with **no DoB captured** (PII minimization) — a valid subset of Adult. 25 (not 18) = the age past which no program-run restriction applies (Close-in-Age safe line) | `isDeclaredAdult` | — |
| **Youth** | under 18 — an **age** classification (`isYouth(dob)`). Absorbs the age-synonym **minor** only | `youth` / `isYouth` | "youth" |
| **Child** | the lead's **offspring / kin** — a **relationship**, age-independent (a 25-year-old is still their parents' child). Distinct from `youth` (age) and `dependent` (non-lead) | `child` | "child" / "children" |
| **Student** | a **pre-college program enrollee** — derived from `ProgramParticipant`, **NOT an age test** | `student` (enrollment contexts only) | "student" only where truly an enrollee |
| **Dependent** | a **non-lead** household member a lead acts for; broader than `child` (a non-lead adult non-offspring is a dependent, not a child) | non-lead subset of `householdMember` | "someone in your household" |
| **Visitor** | a person who is **not a Member** (a non-member at a Location/Event) | scope `all_current_visitors` | "visitor" |

**`Visitor` vs `Visit`** — a **non-member person** vs an **attendance record**; they share a root but are unrelated. Accepted near-collision — no rename, just know the difference.

## Volunteer & program roles

**Never a bare `volunteer`** — the word is one umbrella over three distinct children. (Key Volunteer, below, is a role a Treehouse Volunteer holds, not a fourth child.) And **the Treehouse is 100% volunteer: there is no "staff."**

| Concept | Meaning | Code | UI |
|---|---|---|---|
| **Treehouse Volunteer** | umbrella: a BG-checked, board-approved adult who volunteers — **program-optional** (a bookkeeper is one, with no program) | — | "volunteer" |
| **Volunteer Family** | a Member Family with **no youth/student enrolled**, whose adults volunteer → **reduced membership fee** | `OrgMembership.isVolunteerFamily` (rate) + `VolunteerDesignation` (email pre-auth) — **one concept** | "Volunteer-only family"; ops nav and roster: "Volunteer Families" |
| **Program Volunteer** | a Treehouse Volunteer assigned to a **specific program** | `ProgramVolunteer` (`isCore` → **Core Volunteer**) | "Volunteer" / "Core Volunteer" |
| **Key Volunteer** | a role the Board grants to a Treehouse Volunteer; a role they hold, not a fourth kind of volunteer. A standing role, not a program role: it confers no access by itself. Board Member, background-check reviewer and Finance are granted only to a holder who has also signed the current Key Volunteer Agreement, and the role cannot be removed while one of them is held. Granting it opens the agreement; a new agreement version re-opens it for every holder. The Board grants and removes it (a sysadmin may while no Board Member exists). **Not Keyholder** — Keyholder is not gated on it | `PersonRole` kind `KEY_VOLUNTEER` (`isKeyVolunteer` in `lib/roles.ts` and the session); agreement: `KEY_VOLUNTEER_AGREEMENT` process; versions: `AgreementDocumentVersion` (`KEY_VOLUNTEER`) | "Key Volunteer" |
| **(attendance) volunteer bucket** | courtesy label for present adults — **not a role**; deliberately loose, UI-safe | derived in attendance, by age, not enrollment | "Volunteers/Adults" |

Program roles (all Treehouse Volunteers):

| Role | Meaning | Code | Notes |
|---|---|---|---|
| **Program Leader** | the person responsible for a program | `leadMentorId`, `leadMentor` | policy term; **retire "lead mentor"** in anything people read. The code name `leadMentor` means Program Leader and is kept deliberately, because renaming it would change a security-boundary file together with app code |
| **Program Volunteer** | program helper; **Core Volunteer** = the authorized subset who can run it | `ProgramVolunteer.isCore` | Core's authority is set by the organisation |
| **Program Treasurer** | keeps a program's money; a program may have several. The app records treasurers on a budget bucket, not on the program: with the bucket's owner, they approve its lines | `BudgetOwnerTreasurer` | policy term (*Sponsored Program Policy, Art. III §III.7*); the Board names them on Budgets |

**Retired words (do not use):** `staff` / "program staff" (→ Treehouse Volunteers), `mentor` and `lead mentor` (→ Program Leader / Program Volunteer; program-specific "mentor" language is external), "program instructor" (→ `instructor` is **tool-only**, see Shop & Certification), "dues" (→ **membership fee**; Treehouse is not a membership organization under the law, so what a household pays is a fee, the word used outside the software too).

## Roles & accounts

- **Keyholder** (`isKeyholder`) — a **board-anointed policy role**: a Member who can open a Treehouse Facility; carries facility-rules/emergency responsibility. A standing role, not a presence status (attendance code merely reads it).
- **Board Member** (`isBoardMember`) — a governance role; **distinct from the OrgMembership "Treehouse Member"** (a Board Member need not be a Treehouse Member). Not the bare-`member` this dictionary bans.
- **Treehouse Account** — an internal org-domain (`ORG_DOMAIN`) account; not a real Member Family. `isTreehouseAccount` *(rename pending from `isStaffAccount`)*. `TrustedAdultOrigin.STAFF_ENTERED` is a kept known name with no writer: old rows may carry it, and nothing sets it.
- **Admin** — ⚠️ **UNRESOLVED / do not rely on.** "admin" is a loose derived label (no `isAdmin` column) that means `isSysadmin` in some files and `isSysadmin || isBoardMember` in others. Security-sensitive; deferred to its own discussion (issue #1551).
- **Review / Reviewer** — the BG-reviewer role, the membership review queue, and `BackgroundCheckAttestation.reviewer` are **one concept**, defined under [Background check](#background-check). Trusted-adult review keeps its own **review** + **decider** (`TrustedAdultReview.decidedBy`) — one board member's decision with recorded reasoning, not a two-of-N attestation. **Scholarship Review Team** (see Money) is a third, unrelated.

## Shop & Certification

`Tool` = the **equipment**. A person's competency **on** a tool is their **certification level** (`ToolStatus`); the rungs are the **certification levels** (`ToolLevel`; policy word: "tool rating"). Color and word **align intentionally** (the dot-color UI view bridges them) — interchangeable, record both:

| Rank | Color | Enum (`ToolLevel`) | Label | Meaning | Min age |
|---|---|---|---|---|---|
| 0 | No Dot | *(no `ToolStatus`)* | "Uncertified" | hasn't used the tool here | — |
| 1 | Red | `BASIC` | "Basic" | knows basic safety | 10 |
| 2 | Green | `CERTIFIED` | "Certified" | safe & successful; solo only with a **Tripod** | category-based |
| 3 | Yellow | `DOF` | "DOF" | **Defender of the Finger** — keeps their head when things go wrong | 13 |
| 4 | Blue | `INSTRUCTOR` | "Instructor" | can teach others | 13 |
| 5 | — | `MAY_CERTIFY_OTHERS` | **"Tool Certifier"** | board-appointed; can change a user's certification level | 21 |

Rules:
- **Canonical top label = "Tool Certifier"** *(retire "Shop Certifier")*.
- **`instructor` is tool-only** — "program instructor" is banned.
- **Enum rank ≠ declaration order** — real rank is `BASIC < CERTIFIED < DOF < INSTRUCTOR < MAY_CERTIFY_OTHERS`; make it explicit in the enum *(pending)*.
- **Tool Certifier is per-tool for granting** — a certifier changes levels only on a tool they certify. Holding the level on any tool opens the certification surfaces for all tools.

## Money

**The canonical money word is `fee`.** Kinds: **membership fee** (`BoardSettings.standardMembershipFeeCents`, `BoardSettings.volunteerMembershipFeeCents`), **program fee** (`Program.orgMemberPriceCents` / `nonOrgMemberPriceCents`), plus **shop fee** and **facility fee** (shop and facility are billed separately). `price` = the cents **amount** on a fee, not a rival concept. There is no `Fee`/`FeePayment` model: program payment truth lives in the Shopify pipeline (`ProgramParticipant.status` + `shopifyOrderId`, `shopify_read`, `PaymentException`); the dead `Fee`/`FeePayment` tables were killed in FR7 (#354).

**Payment vs relief** (keep separate):
- **Manual payment** — payment landed **outside Shopify** (recorded in QuickBooks), so a membership activates without a Shopify order. `via: "manual"` / `manualPaymentById`. **Not** a comp.
- **Payment Plan** — installments (`ScholarshipRequestKind.PAYMENT_PLAN`).
- **Scholarship** — a board comp (fee waived). Named in code as `ScholarshipRequestKind.SCHOLARSHIP`.
- **Fee-help request** — the umbrella for both: "this household asked for help with a fee".
  On a program place it is `ProgramParticipant.feeHelpRequest` (`NONE`, `OPEN`, `DENIED`);
  on a membership application it is the flag `OrgMembershipProcess.isPaymentPlanRequested`,
  which a scholarship request sets too.
  Which ask it was lives in `scholarshipRequestKind` (`SCHOLARSHIP` / `PAYMENT_PLAN` /
  `UNSURE`, null on requests predating the column). Granted terms stay out of the app.
- **Scholarship Review Team** — the recipients of scholarship / payment-plan request
  notifications: the finance list (`BoardSettings.financeAlertEmailAddress`). Unset, nothing is
  sent. The canonical UI/copy term — **retire "Finance Committee"** for this concept.

**Bucket vs account** (two separate QuickBooks dimensions). Every booked line has an account; a line has a bucket only when it belongs to one. General income and organization-level gifts book with no bucket, so with no Class:
- **Bucket** — a budget that spending, income or a gift is booked to; posts under its **QuickBooks Class** (`quickBooksClassId`, empty until finance sets it, and lines in a bucket without one wait). Answers *whose budget*. `BudgetOwner`. Buckets are created and mapped to a Class on **Budgets**; a line is assigned to one on the expense's **Assign bucket** step or by **Part Buckets** (expenses), on **Item Categories** (income), and on the donation **Unassigned** and **In-kind Queue** screens (gifts). Retire "budget owner" in UI copy. In code a bucket's id is `budgetOwnerId`, never a bare `ownerId`: `BudgetOwner.ownerId` is the person who owns the bucket.
- **QuickBooks account** — the chart-of-accounts entry. Answers *what the money was spent on* (supplies, equipment). For expenses: `ExpenseQbAccount`; screens: QuickBooks Accounts, and **Account mapping** (rules that pick the account for a line).
- **Part buckets** — the bucket a part's spending goes to, by barcode (`PartOwnerMap`). It picks a bucket, not an account.

## Background check

One flow, three acts to keep apart. **Reviewing is the job; attesting is the act
that ends it; a clearance is what two approving attestations produce.**

**review** (read the report on Averity) → **attest** (one reviewer's judgement of one
adult) → two approvals → **clearance** (dated; the validity window runs from it).

| Term | Meaning | Code | UI |
|---|---|---|---|
| **Reviewer** | the person — a background-check reviewer, or a board member (implicitly one). The role and the job, not the act | `isBackgroundCheckReviewer` / `BG_REVIEWER` | "reviewer" |
| **Review** | the **reading** of the Averity report. Not the decision | `/membership-ops/review`, `/api/membership/reviews` | "review" |
| **Attest** | one reviewer putting their name to a judgement about one adult — the act, and the only thing the app stores | `attest()`, `BackgroundCheckAttestation` | "Attest" |
| **Approve / Reject** | the **value** carried on an attestation — what was judged, never the act of judging | `AttestationResult` | "Approve" / "Reject" |
| **Clearance** / **cleared** | the outcome: two attestations, dated. The re-check window runs from that date | `bgClearedAt`, `PENDING_BG_CLEARANCE`, `Person.lastBackgroundCheck` | "cleared" |
| **Consent** | the applicant's act **in the outside background-check tool**. The app never sees or records it | `getConsentDeepLink` | "consent" (only for the tool's form) |
| **Check started** | someone marked that a person's check was started outside, putting their review in the reviewers' queue. Not consent; approves nothing | `bgConsentAt` (PERSON_BG only), `markCheckStarted` | "check started" |
| **Undecided rejection** | one reviewer rejected the check, alone or beside an approval. A signal for the Board, not a decision: only the Board and the reviewers may know. Alone, it waits for a second reviewer; beside an approval the review is **split** and waits for a Board reset | `rejectionState` `waiting`, `split` | "undecided" |
| **Rejected twice** | two reviewers rejected the check, which decides it. The person's check date ends; a Board reset brings it back | `rejectionState` `decided`, `endBackgroundCheck` | "two reviewers rejected" |
| **Reset** | the board discarding a review's attestations so it needs two new decisions, and giving back a check date two rejections ended. The board never clears a check itself | `boardResetReview` | "Reset for re-review" |

Rules:
1. **A reviewer attests; two approvals clear the check, and two rejections end the
   person's check date.** One word per sense —
   never "approve" for the act, never "attest" for the outcome.
2. **Never "clean," never "passed."** The app never holds the report or its
   result, only that a reviewer read it and what they judged. Both words state an outcome of the report; "I approve
   this person" states the judgement, which is what is stored. Policy's own
   outcome vocabulary is approval, restriction, or denial — a pass/fail framing
   has nowhere to put the middle one.
3. **`clear` never means erase.** Undoing attestations is **discard**. Erasing a
   person's clearance date is **remove**. `clear` is reserved for the outcome
   above — and as a **verb on a button** it reads as *reset* even so, which is why
   the reviewer queue names the outcome with the noun (*complete the clearance*),
   not the verb.
4. **"Attest" is the reviewer's word alone.** An applicant **consents**; a Tool
   Certifier **certifies** (see Shop & Certification).
5. **`PENDING_BG_REVIEW` and `PENDING_BG_CLEARANCE` do not mark review vs
   clearance** — they differ by whether the membership fee is paid. A known misnomer; the enum
   stays, because renaming a status reaches the schema, a migration, and the
   applicant-facing wire.

## Household and application states

A household's standing is read from three places: its membership status
(`OrgMembershipStatus`), its application's status (`OrgMembershipProcessStatus`)
and `Household.archivedAt`. A person's background check adds a fourth, the
check standing. The words for these are easy to misread: "revoked" is taken to
mean refused, and "blocked" is taken to mean unpaid. Use the words below.

Household:

| State | Meaning | Code | Words |
|---|---|---|---|
| **Active** | a current Treehouse Member household | `OrgMembershipStatus` `ACTIVE` | "active" |
| **Lapsed** | an active membership whose valid-through date has passed with no renewal paid. The status stays `ACTIVE` and the household still counts as a Treehouse Member; ending it is the Board's call | `ACTIVE` with `isMembershipLapsed()` true | "lapsed" |
| **Revoked** | a former Treehouse Member household: the Board ended its membership. It keeps app access and loses facility privileges | `OrgMembershipStatus` `REVOKED` | "Revoked" on status badges; **"former member"** in prose |
| **Denied** | the Board refused the household membership. Every person in it is locked out of sign-in. A household with a Board Member in it can't be denied | `OrgMembershipStatus` `DENIED` | "denied" |
| **Archived** | the Board's way to hide an idle family from its lists. It sits beside the membership status and changes nothing about it, so a denied household stays locked out. While archived, the app refuses any change to it. A household member's own sign-in unarchives it, unless its membership is denied; the Board can unarchive it too | `Household.archivedAt` set | "archived" |

Application and person:

| State | Meaning | Code | Words |
|---|---|---|---|
| **Held by a rejected background check** | an application stopped when a reviewer rejected an adult's check. No application enters this state now; the ones already in it stay until the Board acts on that review. The household can't start another | `OrgMembershipProcessStatus` `BLOCKED` | "held by a rejected background check" |
| **Undecided rejection** | one reviewer rejected a person's check. The review waits for a second reviewer, or for a Board reset when the other decision is an approval. Only the Board and the background-check reviewers are told; the person's check date still counts and nothing changes for the household | a `PERSON_BG` review at `BLOCKED`; `rejectionState()` `waiting` or `split` | "waiting for a second reviewer"; "split, needs a reset" |
| **Rejected** | two reviewers rejected a person's check. Their check date ends; a Board reset gives it back | `rejectionState()` `decided` | "rejected by two reviewers" |
| **Disputed** | a person whose check carries a rejection that still counts: their review is held by it, or the rejection was reset by the Board or changed to approve and the check hasn't cleared since. A reading for the Board's pages and the merge refusal; whether a household qualifies is read from check dates | `CheckStanding` `DISPUTED` | "disputed" |

Rules:
1. **Never a bare "blocked".** A reader takes it for a payment block. Always name
   the cause: "held by a rejected background check". The `BLOCKED` enum, and
   names built on it such as `PAID_WHILE_BLOCKED`, stay as they are: like
   `PENDING_BG_REVIEW`, a known name that a rename would carry through the
   schema, a migration and the applicant-facing wire.
2. **"Former member" in prose, not "revoked".** "Revoked" is read as "denied",
   and the two differ: a former member can still sign in; a denied household
   can't.
3. **Archived is not left.** Archiving hides an idle family from the Board's
   lists. It says nothing about whether the family left, and it ends neither the
   membership nor sign-in.

## Attendance / check-in

One activity, a pipeline of distinct stages — name each; keep the scoped verbs:

**scan** (badge tap at a **kiosk**) → **`RawBadgeLog`** (raw event) → **`Visit`** (the attendance record; `VisitSource`) → **attendance** (the rollup view).

**"check-in" / "check-out"** = the **action**; **"attendance"** = the **view**; `Visit` = the internal record. Both "check-in" and "attendance" are canonical in their own scope — do not collapse.

## Shop vs Facility (distinct billable domains — not a collision)

- **Shop** = the makerspace: tools, certifications, shop safety; billed separately.
- **Facility** = the building / attendance / access domain; billed separately.
- Intentionally distinct (separate billing + the shop's own safety rules). The only real overlap to disambiguate: **Shopify** also uses "shop".

## Supervision terms (safety vocabulary)

- **Tripod** — the presence of **3 Members, each ≥ 9 years old**, in an area that is **Observable and Interruptible**; lets a Certified (Green) work solo. *(policy term; not modeled in code)*
- **Two Deep** — two unrelated, non-Student adult Treehouse Volunteers from different households. *(the supervising-adult test implements this, not the attendance count buckets)*
- **Observable and Interruptible** — no locked doors; another adult can see or hear and could enter. *(not modeled)*
- **"dedicated" (DOF/Instructor)** — "actively watching you use the tool" (not wandering). **Not software-enforceable — ignore in code.**

## Named entities (not a person, but carry multi-layer names)

### Trusted Adult

`model TrustedAdult` is an **authorization record**, NOT a person. It involves two people:

- **`disclosedBy`** — the **subject**: the Person who entered the disclosure.
- **`trustedAdult*`** — the **adult being trusted**: `trustedAdultName` / `trustedAdultPhone` / `trustedAdultEmail`, plus an optional Person link `trustedAdultPerson` / `trustedAdultPersonId`. Historically called the **"counterparty"** — that word now survives **only in explanatory prose**, never as an identifier.

Synonyms for the SAME concept across layers:

| Layer | Name |
|---|---|
| Model / DB / relations | `TrustedAdult` (the record) |
| Adult's fields on the record | `trustedAdult*` |
| Policy prose | "dual relationship" |
| Member / board UI label | **"Trusted Adult"** |
| Operational (front-desk) UI label | **"Pickup"** |

**NOT synonyms:** **"guardian" / "guardianship"** (a household lead/parent, or a relationship *type* — never this entity); **`familyContext`** (a distinct *attribute* of the record — the board-facing explanation — not another name for it). The schema carries this same glossary inline above `model TrustedAdult`.

### Emergency Contact vs Trusted Adult

Both are non-household people attached to a household, and **may be the same person, but the sets are not identical — do not merge.** Emergency Contact (`EmergencyContact`) = **who we call in a bad situation**; Trusted Adult (`TrustedAdult`, UI "Pickup") = **who may pick up / transport / be alone with a child.**

### Membership application

**`OrgMembershipProcess` = the membership "application"** — technically an intake process, called an **"application"** because it includes a background check (vendor **Averity**) and **can be rejected**. One `OrgMembershipProcess` = one cycle (`INITIAL` or `RENEWAL`); `INTAKE` is its first stage. An application is **closed**, never archived; **archive** is reserved for archiving a household.
An application's membership year (`membershipYear`) is set when it opens and never changes; `appliesToYear` is the year its payment bought.

### Corporation (aspirational)

`Corporation` / `CorporationLead` / `CorporationMember` — scaffolding for the policy's **Organizational Partner Member** (partner orgs running programs). No corporate partners today; keep as-is, and qualify the bare `CorporationMember` when it's built.

## Program hierarchy (LOCKED)

Product-owner decision — **design to these; do not relitigate the names or shape.**

**Program → Instance → Event** = **definition → offering → occurrence.**

| Level | Semantics | Meaning | Code | UI |
|---|---|---|---|---|
| **Program** | definition | a **reusable definition / template** — a catalog entry (e.g. "Woodworking 101") | `Program` | "Program" |
| **Instance** | offering | one **concrete offering / run** (e.g. "Fall 2026 Woodworking") | **`ProgramInstance`** — **never** bare `instance` / `instanceId` (too generic) | "Instance" |
| **Event** | occurrence | a **dated occurrence / meeting** people check into | `Event` (today's `Event` row **is** this leaf — it stays the leaf) | "Event" |

`Event` is unchanged — the Instance layer is inserted **above** it, not in its place.

## Reference terms

- **Membership Year** = **Sept 1 – Aug 31**, one boundary for the whole organisation.
- **Treehouse Card** — any corporate/business/debit/credit card opened on the Treehouse EIN (reserved for future financial rules).
- **Part ID** — the name every screen gives a catalog item's GTIN, shown in short form (`02B0011` minted, `P000002` provisional, 13 digits for a real barcode). A store's or manufacturer's number for the part is a **part #** (store part #, mfr part #), never a Part ID.
