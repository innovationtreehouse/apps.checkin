# Backlog Index (buckets)

Status: the gap inventory behind `docs/backlog/CUJS.md`, checked against `main` on 2026-11-30.
Every row is open, future, or listed in [§ Dropped](#dropped--not-doing-it) with its reason.
Rows cite issues, PRs and files on `main`. The July baseline's evidence branch no longer exists.

## Legend
- **Origin**: PORT (exists in an Inventory app) · CREATE (net-new) · ENHANCE (extend built checkin) · FIX (open bug) · DECISION (keep/kill or policy call)
- **Readiness** (design→dev pipeline state ONLY):
  - `NEEDS-DESIGN` · `IN-DESIGN` (doc exists, don't-start) · `READY-FOR-DEV` · `VERIFY` (needs code check) · `DECISION` (product/policy answer needed) · `COND` (genuinely gated on an external trigger — see note) · `FUTURE` (wanted later, not planned now; "needs a rule change first" means a register rule must change before it can be built)
  - **NOTE:** "deferred from v1 launch" is NOT a readiness. Items cut from v1 scope are still wanted; their readiness reflects design/dev state, not the old launch call. Only `COND` marks a real trigger-gate (e.g. "adopt once unattended").
- **Src**: chip letter(s). **GH**: existing issue handle (open/closed) or `none`.
- **Size**: S/M/L/XL(epic). IDs are bucket-prefixed and stable for later reference.
- **Workaround**: the current manual workaround if the feature is missing (affects urgency). `?` = not yet assessed · `none` = no workaround, higher pain.

**When an item ships, delete its row.** The closed issue, with a comment naming the shipping PR, is the record. [§ Dropped](#dropped--not-doing-it) holds only items we decided not to do, each with its reason.

---

## 1. Membership & Household  (prefix M)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| M1 | **Ongoing-membership status after lapse** — `OrgMembership.status` is NONE/ACTIVE/REVOKED/DENIED; there is no GRACE or INACTIVE. The membership-sync design (`docs/in-design/MEMBERSHIP_SYNC.md` v3 §2.1) rules that lapse is the Board's revoke: a membership stays ACTIVE until the Board revokes it. A lapsed membership's valid-through shows the last paid year (#3994). Remaining: any ongoing layer the Board wants beyond revoke. Distinct from the built `OrgMembershipProcess` application/renewal lifecycle | ENHANCE | DECISION | L | Board revokes by hand | B,E,generated | none (#1152 is M14) |
| M3 | Stale-application lifecycle (60d archive / 180d purge-if-never-active); only manual dispose exists (#913) | CREATE | NEEDS-DESIGN | M | dispose by hand | B | #1227 (open) |
| M8 | Age-based family cap: <25 same-address may stay; ≥25 own family | CREATE | DECISION | M | handle case-by-case | B | #1231 (open) |
| M12 | **Address UX** — street-address autocomplete/validation | ENHANCE | READY-FOR-DEV | S | type address by hand | F | #315 (open) |
| M14 | Membership-process **visualization** for audit/ops | CREATE | NEEDS-DESIGN | M | ? | F | #1152 (open) |
| M16 | **Blocked application shows the wrong status card** — the alert is fixed (`MembershipFlowStepper` shows "needs attention, team notified"), but the right-column card (`checkin-app/src/app/membership/page.tsx:196-203`) has no BLOCKED case and still says "Follow the steps on the left". Show a neutral message instead, e.g. "Your application is being reviewed — we'll contact you". The applicant never sees the word "blocked" | FIX | READY-FOR-DEV | S | the red alert already tells them (card just contradicts) | D2,verify | #4026 (open); #879 (closed) |
| M20 | **View membership agreement as PDF, view-only** — read the agreement without triggering a Zoho Sign session (applicants previewing before committing + members re-reading their reference copy). The "static template vs the person's own signed copy" choice now leans on `docs/in-design/AGREEMENT_DOCUMENT_VERSIONS.md`, which designs storing the version each person signed; ties CM12 + CM13 | CREATE | NEEDS-DESIGN | S | ask board / start-then-abandon a Zoho sign flow | owner | #1233 (open) |
| M21 | **Alumni pipeline** (Q74): students age out → alumni relationship worth modeling — keep the door open for the classic alumni→mentor return (list membership, status distinct from lapsed member, a returning adult needs their own background check). Scope TBD | CREATE | NEEDS-DESIGN | M | nothing — alumni just disappear | owner | #1234 (open) |
| M22 | **Application archive/restore reads the prior state out of the audit log** — restore finds the archiving entry and reads the earlier state from it. #1430 was closed as not a live bug, because audit entries are not pruned. Kept as design debt: capturing the state at archive time would remove the dependency on the audit log's shape | FIX | FUTURE | S | ? | rules-fold | #1430 (closed, not a live bug) |
| M23 | **Don't re-prompt a household that deliberately shares one contact address** (rules-fold) — a single shared address between members is a deliberate answer, not a missing second contact; intake/validation must not treat it as an omission | ENHANCE | NEEDS-DESIGN | S | ? | rules-fold | #1431 (open) |
| M25 | **Youth school-enrollment status is not captured** (policy divergence) — policy requires a youth without a high-school diploma or equivalent to be enrolled in school; the app has no field for it, so the requirement cannot be checked. Overlaps #1802 (school year / expected exit year on youth) | CREATE | NEEDS-DESIGN | S | ? | divergence | #1442 (open); #1802 (open) |

## 2. Programs & Enrollment  (prefix P)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| P1 | **Program → Instance → Event restructure** — phase 1 shipped (#1807; #1361 closed): the additive `ProgramInstance` tier and backfill. Phases 2–5 (move roster/vols/fee/lead/capacity/dates/age-limits down) are planned in `docs/in-design/PROGRAM_INSTANCE_RESTRUCTURE.md`. Instances are for a program offered several times in a year; a year-over-year run is a rollover (P25), and a program that uses instances is never rolled over. List opt-outs are keyed by list address (MEMBERSHIP_SYNC v3 §2.2), so they don't depend on the instance id | ENHANCE | IN-DESIGN | XL | use flat Program model | B,C,E,F | #155 (open) |
| P2 | **Timed seat holds** (temp hold, expiry, convert to enrollment). **Needs a rule change first:** conflicts with PRG-065 — the app's own count of places is the only gate, and a family can pay until the program ends. Today a claim holds a place with no automatic end (`docs/in-design/CLAIM_FIRST_PROGRAM_SEATS.md`), and rollover adds a `RESERVED` status (#3962), not a timed hold | CREATE | FUTURE | M | ? | B | #1235 (open) |
| P3 | **Waitlist** for full programs (notify on capacity; queue-vs-notify-all open Q) | CREATE | NEEDS-DESIGN | M | ? | F | #942 (open) |
| P5 | Program **archive / un-archive** — archiving a whole Program was rejected in favour of archiving the instance (parked PR #954); waits on P1 | ENHANCE | NEEDS-DESIGN | S | ? | B | #1236 (open) |
| P6 | Shopify **auto-archive** finished programs + empty-category error warnings — partly done another way: the daily sale sweep takes ended programs off sale (`checkin-app/src/lib/programs/saleSweep.ts`, #2022) and claim-first hides public store items. Remaining: the empty-category warnings | CREATE | NEEDS-DESIGN | S | ? | B | #1237 (open) |
| P8 | Program-leader **custom enrollment "key info" fields** (custom-question schema) | CREATE | NEEDS-DESIGN | M | ? | B | #1238 (open) |
| P10 | Time-limited **member exclusivity** ("member-visible until date X" — today only the `orgMemberOnly` boolean) | ENHANCE | NEEDS-DESIGN | S | ? | F | #152 (open) |
| P11 | Program removal: 15-day warning + leader **Pause** (30d, once/yr); privacy-preserving "Incomplete Membership" label. Overdue is a classification, not an action (PRG-034): this row is the warning; removal itself is P12 | CREATE | NEEDS-DESIGN | M | ? | B | #1239 (open) |
| P12 | Program-removal enforcement (stale/grace/expiry, scheduled). **Needs a rule change first:** conflicts with the "people decide about people" principle (PRG-058) — no automation removes a family, and overdue is a classification, not an action (PRG-034). The scholarship grace sweep was removed on the same ground (#3521) | CREATE | FUTURE | M | remove stale enrollments by hand | B | #1240 (open) |
| P13 | Manual-only programs (payment follows enrollment) — most of it already works (#1241 HOLD). With claim-first, the app's own count is the only gate (PRG-065), so the "no Shopify limit" half no longer applies. Remaining: confirm payment-follows-enrollment for a program sold nowhere | CREATE | VERIFY | S | ? | B | #1241 (open) |
| P14 | **Checkin → public Google Calendar feed** (Q83): programs/events created here publish to the website's Google Calendar. MUST include **display rules for cancellations + last-minute moves** so the public view never gaslights people — a changed event shows AS changed, not silently swapped. The narrow .ics export slice is #1360 (parked PR #952 attempted it); P14 is the full live feed. Ties CM11, CM14, P24 | CREATE | NEEDS-DESIGN | M | hand-edit the Google Calendar | B,owner | #1242 (open); #1360 (.ics slice) |
| P15 | Volunteer↔instance assignment (leader assigns; volunteer self-removes) | VERIFY | VERIFY | S | ? | B | #1243 (open) |
| P20 | **My-Programs roster surface** for leads — roster + contact, attendance summary, stats, CSV (net-new read surface beyond the inbox; parked PR #964 is a scope source). The roster since gained parents' phone numbers (#1403) | CREATE | NEEDS-DESIGN | M | ? | PR#964 | #1364 (open) |
| P21 | **T-shirt size on Person** — size field for participants + adults (some parents too), with **staleness/refresh policy** (size set too long ago → re-confirm reminder; refresh window likely age-based since youth grow — open design Q) | CREATE | NEEDS-DESIGN | S–M | collect sizes by hand (forms/spreadsheet) | owner | #1244 (open) |
| P22 | **Program "issues t-shirts" flag + missing-size ops surface** — program attribute; flag gaps to families; dashboard for ops/program leads (+assistant leads) of students in shirt-issuing programs with no/stale size (fits the existing compliance-dashboard `peopleMissingDob` + nav todo-count pattern) | CREATE | NEEDS-DESIGN | M | chase sizes over email | owner | #1245 (open) |
| P23 | **Program add-on offers → Shopify checkout (deadline-gated)** — design as a GENERIC "buy N by deadline so we can order" pattern; instance 1 = **t-shirts** (students AND adults, N comped per student + paid extras, comp policy TBD); instance 2 = **meal fees for parents at far-away competitions** (Q41). Reuses program↔Shopify variant + webhook plumbing | CREATE | NEEDS-DESIGN | M–L | manual order collection + side spreadsheet to vendor | owner | #1246 (open) |
| P24 | **Treehouse-wide / cross-program events** — an org-level event can appear on one or MORE program calendars (e.g. library visit with reps of 3 teams). Breaks the event-belongs-to-one-program assumption → event↔program many-to-many or org-event + program associations; affects attendance association + who's notified/RSVPs. Model it inside the P1 restructure rather than bolt-on; ties P14 calendar | ENHANCE | NEEDS-DESIGN | M | duplicate the event per program by hand | owner | #1247 (open) |
| P25 | **Year-over-year rollover for any recurring program** — on new-run creation, last run's participants carry over with a first-refusal window, and the board prices the new run. Being built: design `docs/in-design/PROGRAM_ROLLOVER.md` (#3686); steps so far #3956 (schema), #3962 (`RESERVED` status), #4008 (program administrators and the rollover routes). Each year's run is its own `Program` row; rollover does not use the instance tier (P1) | CREATE | READY-FOR-DEV | M | recreate + re-enroll by hand, dibs by email | owner | #1248 (open) |
| P26 | **External FIRST registration tracking** — enrollment here ≠ registered with FIRST (Q48). Phase 1: per-program **links to external registration** + P22-style gap dashboard ("enrolled here, not registered there"). Phase 2 ambition: **sync/expose FIRST registration state** in checkin. Texas wrinkle: students AND mentors must register with FIRST-NH **and** FIRST-Texas — two external registrations per person | CREATE | NEEDS-DESIGN | M | chase families by email, track in heads | owner | #1249 (open) |
| P27 | **Trip mode — temporary access expansion for off-site events** (Q44/Q54): during a trip window, chaperones/leads get the P20 roster surface incl **emergency contacts + allergies** on their phone; access is time-boxed to the event, then auto-revoked. Needs think-through (who grants, scope, audit). Ties P20, SA7, RB8 row-visibility | CREATE | NEEDS-DESIGN | M | printed sheet in a binder | owner | #1250 (open) |
| P28 | **Program "requires signed waiver" feature** (Q61): a program can require a waiver signed at/for enrollment (summer camps are big enough to need one); gate enrollment on it + track who signed (Zoho pattern like the membership agreement). Trips explicitly do NOT need one (covered by membership agreement; non-members don't come). Ties CM12 templates | CREATE | NEEDS-DESIGN | M | paper waivers in a folder | owner | #1251 (open) |
| P29 | **PL "paid?" reminder signal** — per-participant covered / in-process / reminder-due, derived from `ProgramParticipant.status`; tier-gated to the PL band so full-pay/scholarship/plan stay indistinguishable. Likely surfaces on the P20 My-Programs staff home; relates P13 | CREATE | NEEDS-DESIGN | S | PL asks the treasurer / checks Shopify | F | #1336 (open) |
| P31 | **A run may narrow enrolment eligibility but never widen it** — price is set by the board on the program definition; a single instance/run may tighten an age range or a member-only restriction but may never loosen one. The `ProgramInstance.minAge` columns exist, but no write path sets or enforces them. Home: `PROGRAM_INSTANCE_RESTRUCTURE.md` | CREATE | IN-DESIGN | M | ? | rules-fold | #1434 (open, ties P1) |
| P34 | **Move a sign-up between similar programs** — a sysadmin moves a child from one program to another (e.g. swapping FLL teams). The side effects are the design: the participant's status, payment-plan state and the two programs' prices | CREATE | NEEDS-DESIGN | S–M | remove and re-add by hand | #1323 | #1323 (open) |

## 3. Attendance & Facility  (prefix AT)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| AT1 | **Attendance inference** confidence / ambiguity / reconciliation **state** (association is deterministic single-match today) | ENHANCE | NEEDS-DESIGN | L | ? | B,E | #1252 (open) |
| AT2 | Attendance **ambiguity resolution** (overlapping programs; admin resolves; report flag; 30d reminder) | CREATE | NEEDS-DESIGN | M | ? | B | #1253 (open) |
| AT4 | **Volunteer-hour derivation from assignments** (today = residual present-but-not-enrolled, not from VolunteerDesignation) | ENHANCE | NEEDS-DESIGN | M | ? | B,E | #1255 (open) |
| AT6 | **Two-deep supervision: the accepted shortfalls** — built in `checkin-app/src/lib/supervision.ts` (#1670, #3727, #3737): it counts cleared adults from distinct households and stops the drop below two. A youth with an adult of their own household inside is covered, and that adult need not be cleared (ATT-092). Two-deep is a warning; it does not stop anyone entering or checking in (ATT-027). Known gaps against the policy are accepted limits for now: students counted as adults (revisit with #1802), related adults living apart counted as two | ENHANCE | COND | M | ? | B,E,divergence | #1802 (open, revisit trigger) |
| AT11 | **Badge-print tracking** — `BadgePrint` model + facility-ops report of who has/hasn't had a badge printed in year X (net-new; parked PR #962 is a scope source; print-badges has only a membership-year picklist, #1701) | CREATE | NEEDS-DESIGN | S | ? | PR#962 | #1363 (open) |
| AT15 | **Correction-significance thresholds as a board setting.** The source weights, the flag threshold and the proxy multiplier are fixed values in the app; the board has not calibrated them. Move them to BoardSettings and set them against real correction volume from the review screen. | ENHANCE | DECISION | S | change the values in code | owner | none |
| AT16 | **Acknowledge a flagged correction.** Flags are a feed on the corrections screen with no state. If the board wants to track which flags it has reviewed, add a light acknowledged state per flag, not an approval workflow. Build only when the board asks. | ENHANCE | DECISION | S | none needed until asked | owner | none |
| AT17 | **Who a correction flag reaches.** The real-time email goes to the board only, for every flagged change. Open: whether overwriting a staff roster mark also notifies the lead who made it. | ENHANCE | DECISION | S | board forwards by hand | owner | #1509 (open) |

## 4. Safety & Compliance  (prefix SA)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| SA3 | **Scheduled household-composition sweeps** — recompute safety obligations as membership/ages change: (a) flag a household that has lost its only background-checked adult — detection is still unbuilt; the response is decided: warn, and people decide (MEM-111), no automatic block (#1552 asks the same question); (b) when a youth turns 18, recompute their own obligations — partly exists as the `membership-audit/turning-18` report | CREATE | NEEDS-DESIGN | M | ? | B,divergence | #1261 (open) |
| SA4 | BG-alert cascade (passive drift, program-lead alerts, escalation/re-notify). At the day-30 threshold loop **board + program-lead(s) IN PARALLEL**; monthly re-notify reaches **everyone** (student/household + board + lead). Program-lead gets the **overdue-student SIGNAL** (the conversation is in-person, not modeled). The board's "reset the timer" control landed (#1412: confirm attestations + a way back); the parallel board+lead escalation loop remains. Parked PR #961 is a scope source | ENHANCE | NEEDS-DESIGN | M | ? | B,PR#961 | #1262 (open) |
| SA7 | Front-desk/keyholder access to **allergies** where food served — **DECIDED: keyholders CAN see** (2026-07-22). Grant keyholder/front-desk read of `allergies` (still personal tier today) | ENHANCE | READY-FOR-DEV | S | ? | F | #714 (open) |
| SA9 | **Families see their own tool certs** (Q71 — "probably yes"): household/member view of each person's tool levels (data is public-by-design already; this is a member-facing surface, not a new grant) | CREATE | READY-FOR-DEV | S | ask at the desk / check the posted board | owner | #1263 (open) |
| SA10 | **Cert-upgrade request** (Q71): a member proposes "I think my X cert should be upgraded" → tags/notifies that tool's certifiers to schedule the review. Lightweight queue, not a workflow engine | CREATE | NEEDS-DESIGN | S–M | ask a certifier in person | owner | #1264 (open) |
| SA11 | **Volunteer-onset background-check trigger (per-adult)** — any adult who starts volunteering needs their OWN check at that point, event-driven, off-cycle. Partly built another way: taking a position without a current check warns, records the acknowledgement and tells the person how to start a check, and naming a program leader without one is refused (#3725). Per-adult stamps shipped (#1470). Remaining: the event-driven trigger itself. #1429's title still says "household-scoped"; the obligation is per adult | CREATE | NEEDS-DESIGN | M | warned at position grant; otherwise caught by the compliance list | rules-fold | #1429 (open) |
| SA14 | **Second-adult-volunteer requirement is not a scheduling precondition** (policy divergence) — a session can be scheduled without the required second adult volunteer; policy makes it a precondition of scheduling. Gates scheduling, not the room (AT6) | CREATE | NEEDS-DESIGN | M | leaders arrange it by hand | divergence | #1438 (open) |
| SA15 | **No age minimum checked against a certification level** (policy divergence) — nothing stops a nine-year-old being recorded as certified, or someone under twenty-one being recorded as a certifier. Not enforcing it is an accepted limit; the Board wants it enforced eventually, at low priority (#2644). Depends on SA16 | CREATE | FUTURE | M | ? | divergence | #1439 (open); #2644 (open) |
| SA16 | **Tool category is not modelled** (policy divergence) — the split between hand, heat, powered-motion and high-hazard tools has no representation, so the different age floors and supervision rules that follow from category cannot be enforced. Prerequisite for SA15 | CREATE | NEEDS-DESIGN | M–L | ? | divergence | #1440 (open) |

## 5. Finance — Receipts & Reimbursement  (prefix FR)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| FR8 | **Card-statement ↔ receipt reconciliation** (Q87): match card-statement transactions against received receipts → "which transactions still lack a receipt" chase list. Net-new companion to receipt intake | CREATE | NEEDS-DESIGN | M | hand-match against QB reconcile / printed statement | owner | #1268 (open) |

## 6. Finance — Expense & QuickBooks  (prefix FE)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| FE2 | Budget owners; owner↔PN associations; owner-conflict resolution — bucket owners and the ownership map exist (`/budgets`, `/expense/ownership-map`). #1273's questions predate them; what's left is owner-conflict resolution, if it's still wanted | PORT | DECISION | S | ? | A,B | #1273 (open) |
| FE4 | **Capital-asset sticker reminder** — the capital register and asset numbers shipped with the expense port (#1901, #1956). Remaining: remind finance to put the asset sticker on the physical item, and close the reminder once it's on | CREATE | NEEDS-DESIGN | S | finance remembers | A,B,owner | #1275 (open) |
| FE6 | Membership/plan payment → QuickBooks — the income lane (`/income`) carries Shopify income to QuickBooks; check whether membership payments already land there before building anything. #1277's HOLD note ("no QuickBooks integration") is out of date | PORT | VERIFY | L | ? | B | #1277 (open) |
| FE7 | **Shop-hour fee → QB inter-class journals** (Q49, concretizes GC-PROGRAM-FINANCE): a base **per-hour fee charged to programs** (+ surplus for shop-using programs) virtually hits each program's P&L as **real QuickBooks journals between classes**. Checkin already has the hours; given **hourly rates + application rules** it could initiate the journals. **Cadence: journaled MONTHLY** (Q88). (Owner: more nuances exist, not yet specified) | CREATE | NEEDS-DESIGN | M–L | hand-built QB journals | owner | #1278 (open) |
| FE8 | **Budget-vs-actual status view** for program leads / assistant leads / program treasurer (Q62): approved operational budget + up-to-date actual expenses → live budget-status per program. **Cadence (Q88): semi-rolling/monthly — receipts presentable semi-live as they land, building-fee journals monthly; leads ask per-PROGRAM, not per-calendar-period.** Actuals now exist (expense lane, budget buckets at `/budgets`); the approved-budget figure still lives outside the app (see Program Budgets in § Consciously not modeled). Depends on FE7 | CREATE | NEEDS-DESIGN | M | treasurer's spreadsheet | owner | #1279 (open) |

## 7. Finance — Donations  (prefix FD)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| FD3 | Donation entry — in-kind and hand-deposit intake exist (`/donations/in-kind`, `/income`). Remaining: the automatic donation-receipt email, unverified; check before building | PORT | VERIFY | M | ? | A,B | #1282 (open) |
| FD6 | **Team sponsorship intake** — a company sponsors a specific team, often by **check** (Q40): income-intake gap — record, receipt, and **allocate to that team/program**. The per-team allocation leg is net-new | CREATE | NEEDS-DESIGN | M | check goes to QB by hand, allocation in heads | owner | #1284 (open) |
| FD7 | **Year-end giving statement** (Q75 — "decent idea"): annual per-donor tax summary of all donations that year | CREATE | NEEDS-DESIGN | S | hand-built letters | owner | #1285 (open) |

## 8. Catalog & Inventory  (prefix CI)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| CI5 | Cross-system catalog sync (local↔global federation) — both catalogs now live in checkin (`packages/global-catalog`, `packages/local-inventory`). #1290's HOLD asks whether a separate local side is left to federate | PORT | DECISION | M | ? | A,B | #1290 (open) |

## 9. Commerce & Payment Reconciliation  (prefix CO)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| CO4 | In-flight-checkout cutover: old cart permalinks never expire; dual variant-id recognition + deprecation window | ENHANCE | NEEDS-DESIGN | S | ? | C | #1292 (open) |
| CO5 | **DiscountCodeRule registry** (board-managed coupon eligibility rules) | CREATE | NEEDS-DESIGN | M | ? | D2 | #1085-ref |
| CO6 | Pricing **drift auto-check** against Shopify — the premise changed: segment pricing is retired, member pricing is minted codes, and seats are claim-first. Re-scope what's left to compare before building; the scheduled store-stock drift check is #3433 | CREATE | DECISION | M | ? | C,F | #625 (open) |
| CO7 | Shopify config-drift reconciliation (dev↔prod variant/config) + archive-status contract (#955) | CREATE | NEEDS-DESIGN | M | ? | D2 | #1293 (open) |
| CO9 | Real-dev-store checkout testing promoted optional→required: the in-process mock never runs Shopify's checkout or discount engine, so a minted member code is only exercised for real on the dev store. #1294's title still names segment-pricing phase 2, which is retired | CHORE | READY-FOR-DEV | S | ? | C | #1294 (open) |

## 10. Communications & Mailing Lists  (prefix CM)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| CM1 | **Mailing-list auto-sync** — design `docs/in-design/MEMBERSHIP_SYNC.md` v3 (#3685): a desired-state function, a `ListSyncState` ledger keyed by list address, per-target population rules, and a four-PR rollout plus its boundary PR. Gated on program rollover (#1248, P25). Unbuilt | CREATE | IN-DESIGN | L | ? | B,D2,PR#1197 | #1466 (open); #943 (adjacent) |
| CM2 | **Coverage-drop detection** (RESCOPED per SYNC-4 — NOT auto re-add): household loses its last synced lead → notification + board dashboard surface. Warn-only, matching the app's posture elsewhere; automation reconsidered after frequency/reasons learned | CREATE | IN-DESIGN | M | ? | B,PR#1197 | #1295 (open) |
| CM3 | Ghost / externally-added-unknown detection — shape decided (PR #1197): same `listMembers` call, reverse diff → surfaced on a screen (board / program-lead viewpoint); sync **never auto-removes anyone it didn't add**; bulk-remove = checkbox-select rows (incl. select-all), not "remove all ghosts" | CREATE | IN-DESIGN | M | ? | B,PR#1197 | #1296 (open) |
| CM5 | Scheduled compliance/reminder emails — every send now goes through `sendTemplated` (#2710). Re-check whether any compliance or reminder send is still missing before scoping | FIX | VERIFY | — | ? | B,E | none |
| CM6 | **Per-program Google Groups, auto-managed** (Q55 spec): the sync models **only the team list** (parents+students+volunteers); **parents-only + mentors-only lists explicitly FUTURE** (they exist today outside checkin). List addresses = fields on Program; **Slack config = its own table attached to Program** (non-null row may imply "uses Slack"). "Youth auto-included" = the liberal under-13 alternative held for board DECIDED 13+ for now (2026-07-22, SYNC-1); liberal option parked for future revisit | CREATE | IN-DESIGN | M | leads maintain Google Groups by hand | B,owner,PR#1197 | #1298 (open) |
| CM10 | **Newsletter enroll** — in-app comm-settings opt-out confirmed = one leg of the bi-directional intent model (SYNC-2). Population default: **1 household lead per family** on newsletter + members list; others join at discretion; no secrets — **13+ youth welcome on the members list** | CREATE | READY-FOR-DEV | S | ? | F,PR#1197 | #943 (open) |
| CM11 | **Event cancel notifies** registered participants (RSVP path ripped out — rescope) | FIX | READY-FOR-DEV | S | ? | F | #472 (open, rescope) |
| CM12 | Agreement/receipt **template management** [board] (Membership, Waiver, Key-Vol, Dual-Rel, Donation-Receipt) — email templates shipped separately (#1333), and agreement document versions are designed in `docs/in-design/AGREEMENT_DOCUMENT_VERSIONS.md`. Re-cut what's left against those two | CREATE | NEEDS-DESIGN | M | ? | B,C | #1299 (open) |
| CM13 | **Policy library in-app** — all org policies (source of truth = Google Drive) + bylaws + a procedure or two, visible + linked from the app. Curated link list (board-manageable, not a doc mirror); design calls: where it lives in nav, member-vs-public visibility, hardcoded vs settings-managed links | CREATE | NEEDS-DESIGN | S | hunt Google Drive / ask board | owner | #1300 (open) |
| CM14 | **Prospect path** (Q77): prospective families log in + subscribe to newsletter + get notified of programs — pre-membership account tier; open house = an event on the **public calendar**. Depends on newsletter (CM10) + public-facing calendar (P14-adjacent) landing first | CREATE | NEEDS-DESIGN | M | interest lives in someone's inbox | owner | #1301 (open) |

## 11. Platform, Admin & Automation  (prefix PL)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| PL1 | Aggregate **exception queue** — the Problems list is now the only alert path (#3609); receipt, expense and inventory failures land there. Sync follow-ups stay separate (`SyncFollowUp` in MEMBERSHIP_SYNC), because each audience needs its own view. Remaining: whatever still fails without reaching the Problems list | ENHANCE | VERIFY | M | ? | B,C,PR#1197 | #1302 (open) |
| PL2 | **Audit logging of PII reads** + reason field (today CREATE/EDIT/DELETE only, no READ, no reason). #2742 retired the per-route donor-read audit | ENHANCE | NEEDS-DESIGN | M | ? | B,E | #1303 (open) |
| PL3 | Audit-log event entities as **clickable links** | ENHANCE | READY-FOR-DEV | S | ? | F | #1151 (open) |
| PL4 | Program-leader **time-scoped contact access** — today a program's leaders reach a family through its household leads and emergency contacts with no time window (PRG-096; #1403 added parents' phone numbers to the roster), and access not ending after a program is an accepted limit. A post-program cutoff is planned. Kept as future work: emergency contacts ±7 days and contact details ±90 days, allergies on the ±7-day window (SA7), for the lead, assistant lead and core volunteers, failing closed on missing dates and saying why. Parked PR #963 is a scope source | ENHANCE | FUTURE | M | ? | B,C,PR#963 | #1304 (open) |
| PL5 | **Auto-purge** of disposed/expired data — there is no complete retention policy, and keeping data indefinitely is an accepted limit. Deletions ship one at a time: receipt files (#3663), s-read raw logs (#3802), adult DoB (#1326). A general purge waits on a retention policy | CREATE | DECISION | M | ? | D2 | #913-ref |
| PL6 | Lifecycle: transactional outbox / DB CHECK constraints / `classify` badge + SQL view (was decided-deferred architectural) | ENHANCE | COND | M | ? | C | #1305 (open) |
| PL7 | s-read FUTUREWORK: projection DLQ, replay/reset-watermark admin ops, alarm wiring, in-VPC migrate-runner | ENHANCE | COND | M | ? | C | #1306 (open) |
| PL10 | Index page: command palette (Cmd-K), dynamic detail results, keyboard nav (nice-to-have) | CREATE | NEEDS-DESIGN | M | ? | C | #1309 (open) |
| PL12 | Dev tooling — persona-mint, impersonation and the dev-dashboard macros already ship (`docs/ops/dev-instance.md`); #1310's HOLD asks what's left | ENHANCE | VERIFY | S | ? | C | #1310 (open) |
| PL13 | Test coverage → ~80% — the live plan is `docs/test-coverage-plan.md` | CHORE | READY-FOR-DEV | M | ? | C | none |
| PL14 | **Staleness auto-notification framework** — registry-driven daily household nudges + weekly board digest for aging renewals/trusted-adults/broken-emails (net-new; parked PR #958 is a scope source). Must honour member opt-outs, which `Person.notificationSettings` now drives (`lib/notifications.ts`, `lib/emailRecipients.ts`) | CREATE | NEEDS-DESIGN | M | ? | PR#958 | #1362 (open) |
| PL15 | **Annual org metrics report** (Q62): member-family count, total participant count, volunteer count, volunteer hours — the numbers the board hand-builds every year, from data checkin already has | CREATE | READY-FOR-DEV | S | hand-count from queries/exports | owner | #1311 (open) |
| PL16 | **Org task/todo board** (Q73): "here's what the Treehouse needs done" — one-time AND repeating tasks volunteers can see/claim. Lightweight chore board, not project management | CREATE | NEEDS-DESIGN | M | word-of-mouth / whiteboard | owner | #1312 (open) |
| PL17 | **`calculateAge` birthday rollover** — #1346 closed with every date/time finding shipped. One question is left: `calculateAge` (`lib/time.ts`) reads UTC fields, so it is right only where callers pass the org-zone calendar day as `asOf`. Check the callers. Standing rule: `docs/conventions.md`, "A day is not a moment" | FIX | VERIFY | S | none; the exposure is the hours between UTC midnight and local midnight, on a birthday | design-PR | #1346 (closed) |
| PL18 | **React error boundaries** — no `error.tsx` or `global-error.tsx` anywhere in `src/app`, so a render error blanks the page. Add a root boundary, then per-section ones where a section can fail on its own | ENHANCE | READY-FOR-DEV | S | reload the page | arch-ideas | none |
| PL19 | **Schema validation of request bodies in checkin's own routes** — the libraries under `packages/` parse payloads with Zod; checkin's own routes hand-check `req.json()` (4 of 386 route files use a schema). Parse at the route edge so a malformed body never reaches a service | ENHANCE | NEEDS-DESIGN | L | per-route hand checks | arch-ideas | none |
| PL20 | **Shared UI components still inlined** — `RoleBadge`, `PageLoader` and `PageContainer` are shared; modal overlay, person card and form field are still re-written per page (`AdminEditHouseholdModal` and `RolesEditModal` each carry their own overlay) | CHORE | READY-FOR-DEV | M | copy from a neighbouring page | arch-ideas | none |
| PL21 | **Design tokens over inline styles** — 84 `.tsx` files style with inline `style={{…}}` and literal colours; no CSS modules and no token layer, which rules out `:hover`/`:focus` and media queries on those elements. Ties #1365 (palette sweep; parked PR #1109 is a scope source) | CHORE | NEEDS-DESIGN | L | none | arch-ideas | #1365 (open) |
| PL23 | **`SystemMetricLog` retention** — the table grows without limit; `ErrorLog` already keeps 30 days. Prune metrics past a set age. The audit log is a record, not telemetry, and is out of scope | ENHANCE | READY-FOR-DEV | S | none | arch-ideas | none |
| PL24 | **Response caching for the remaining read-heavy, low-churn routes** (tools, past events) — the active-programs list already uses `staleWhileRevalidate` (`api/programs/route.ts`, via `lib/staleCache.ts`) and current attendance uses `invalidatableCache` (`lib/getFullAttendance.ts`), so this row covers only the uncached routes; extend one of those rather than adding a third mechanism. Build when load says so | ENHANCE | COND | S | none needed yet | arch-ideas | none |
| PL25 | **Role rejection in middleware** — `src/middleware.ts` gates the dev and staging instances and caps body size; it does no per-section role check before the route runs. A boundary file: any change ships in its own PR | ENHANCE | DECISION | M | route-level `withAuth`/`handler()` gates | arch-ideas | none |
| PL26 | **Push `"use client"` down to interactive leaves** — 85 of 151 pages are client components at the page root, so whole views ship to the browser and fetch after load | CHORE | NEEDS-DESIGN | L | none | arch-ideas | none |
| PL27 | **Audit rows in four library packages are not checked to commit with their change** — the app guard (`auditInTransaction.test.ts`) scans `checkin-app/src` only; receipt and workflow-mapping have their own audit-in-transaction tests, but `packages/expense`, `packages/income`, `packages/bulk-donation` and `packages/global-catalog` (`orgEvent`) write audit rows with no such test. Add one per package, fixing any row written outside its change's transaction | CHORE | NEEDS-DESIGN | M | none | arch-ideas | none |

## 12. Auth, RBAC & Security  (prefix RB)  — one item per proposed role (Q3)

| id | item | origin | readiness | size | Workaround | src | GH |
|----|------|--------|-----------|------|----|-----|-----|
| RB1 | Role: **Program Treasurer** (budget-owner / line-item approval) — is it a role? what does it deserve? | CREATE | DECISION | M | ? | B,C | #1313 (open) |
| RB2 | Role: **Finance** — `PersonRoleKind.FINANCE` exists and gates the Finance section (#2543). #1314 is still open as a decision; what's left is its scope, if anything | CREATE | DECISION | S | ? | B | #1314 (open) |
| RB4 | Role: **Catalog Manager** — `PersonRoleKind.INVENTORY_MANAGER` exists (#1832); #1316 asks what a catalog role would add | CREATE | DECISION | S | ? | B | #1316 (open) |
| RB6 | Role: **Assistant Lead** (attendance/roster + move meetings; NOT settings/pricing/enrollment). Rollover added `ProgramAdministrator` (#4008), a per-program grant; decide whether it covers this. PL4's future windows name assistant lead as a grantee | CREATE | NEEDS-DESIGN | M | ? | C,D2 | #437-ref |
| RB7 | **Admin role ambiguity** 🔴 ("admin" = isSysadmin some files, +isBoardMember others) — resolve, security-sensitive | ENHANCE | NEEDS-DESIGN | M | ? | C | #1318 (open) |
| RB8 | Declarative **row-visibility** enforcement (query-side), complements field-tier stripping. First query-side row security shipped: Postgres RLS hides archived households (#2849); #957 stopped raw-row echoes on household write routes. The broad declarative enforcement remains | ENHANCE | NEEDS-DESIGN | L | ? | C,F,merged | #1134 (open) |
| RB9 | Cross-system **identity reconciliation** — join the same human across Shopify/QB/Google on **email**. The Shopify facet is the `PaymentException` `UNMATCHED_ORDER` engine. The Google-list leg is designed in CM1 (email changes propagate to every checkin-managed list; the sync ledger stores the applied email per row). QuickBooks posting now ships (`packages/quickbooks`), so the QB leg is no longer blocked. Real net-new = an email-drift detector (person's Shopify/contact email ≠ checkin email → payments/list silently miss them) | CREATE | NEEDS-DESIGN | L | ? | B,V5,V7,PR#1197 | #1319 (open) |
| RB12 | `handler()` consolidation end-state (84 route files still on `withAuth`/`withKiosk`/`withCron`, 283 on `handler()`) + response-envelope phase 2 | CHORE | READY-FOR-DEV | L | ? | C | #721 (open) |
| RB13 | §7.7 security library extraction (`@checkin/security`) — #281 was closed, but no `packages/security` exists | CHORE | NEEDS-DESIGN | L | ? | C | #281 (closed) |
| RB14 | Unbuilt scopable+sensitive routes pending scoping (`OPT_OUT_PENDING_ROUTE`, 27 entries in `security/scopeBindings.ts`) | CREATE | NEEDS-DESIGN | M | ? | C | #1321 (open) |
| RB18 | Auth-app: **do NOT port** — checkin RBAC supersedes (recorded for scope clarity) | — | — | — | ? | A | none |
| RB20 | Vocab rename ledger: leadMentor→ProgramLeader, staff→Treehouse Volunteer, dues→membership-fee, ToolLevel explicit rank, dependent retire+BUG-2, payment "certified"→"manual", **+ "Review/Reviewer" term convergence** (BG-reviewer / attestation-reviewer / membership-review / trusted-adult "decider" — decide one canonical word or keep distinct), etc. Partly done | CHORE | READY-FOR-DEV | M | ? | C | #1322 (open) |
| RB22 | **`'member'` field-visibility TIER — rename to `orgMember` or bless as-is?** — the security *visibility* tier `'member'` (a typed access contract, `member`-view holds member+public) is a different axis from the org-membership noun and was deliberately left OUT of the Phase-4 rename. Open question whether a rename is even wanted (reads fine as "member-visible"). If done: ~60 lines of `'member'` tokens in `registry.ts` scope arrays + one `@sensitivity:member` tag + generated classifications + parser guards — **partly tsc-blind**, needs the full jest security suite as the net (over/under-grant risk). Its own slice, low priority. | ENHANCE | DECISION | S | leave as-is (works) | vocab sweep | #2348 (open) |

---

## Reverse coverage — open GH issues → backlog mapping

All 40 open issues are associated above **except** these, which are pure bugs/chores that don't merit a backlog *feature* (track as-is in GH), or are stale/close-candidates:

- **Closed by hand** (2026-07-20, audit-confirmed done): #237, #235, #160 — no longer tracked here.
- **Keep/kill decisions**: #354 (FR7), #975 (CO8).
- **Rescope**: #472 (CM11 — RSVP ripped out).
- Everything else maps to an item above (see GH column). No open issue is unaccounted-for.

## Near-term priority signals (from Q33 triage)

Owner-assigned relative priority. Not a schedule — a lean. Items that have since shipped are gone from this list.
- **Soon / near-top:** **M1** what the Board needs beyond revoke for lapsed memberships.
- **Short term:** **P1** program→instance restructure (phases 2–5) · **M16** blocked-application status card (#4026) · **P14** program calendar load (Google Calendar).
- **Being built:** **P25** program rollover; **CM1** mailing-list sync follows it.
- **Short–medium:** **P13** manual-only programs.
- **Medium term:** **P3** waitlist (#942) · **P10** member-visibility timing (#152). P2 seat holds needs a rule change first.
- **Medium-ish:** **CM11** event-cancel-notify (#472).
- **Discuss / tee up:** **RB7** admin-role ambiguity (a decision conversation).
- **Soon, pending buy-in:** **RB8** declarative row-visibility (#1134).
- **Needs real data first:** **AT1/AT2** attendance inference/ambiguity — assess with real data before scoping.
- **Lower:** **PL2** PII read-audit.

## Consciously not modeled (no real timeframe)

Deliberately parked — real concepts, but we do not intend to model them in any foreseeable timeframe.
Not dropped (they're valid), not backlog (no plan to build). Revisit only if priorities change.

| item | why parked | src |
|------|-----------|-----|
| **AT7** — age-based shop/tool state from who's present | No control point (system doesn't lock shop doors/tools) → tracking has no value. Distinct from two-deep (AT6, which IS in scope). | B,C · Q12 |
| **Repeat-donor CRM** — recurring-donor relationships, thank-yous, next-year asks | Heavily deferred (owner: "not in the next 2 years"). Intake/receipting IS in scope (FD3/FD6/FD7); the relationship layer is QB/Benevity's lane for now. | Q76 |
| **Machine-status comms** — "laser down this week" member notice | Too rare to build for. Heavily deferred. | Q82 |
| **Program Budgets** — budget lifecycle (draft→Board approve→carry-over/revert), incl. much of GC-FIN-CONTROL's budget layer | Very low priority; not painful. Program budgets are handled outside the app; budget buckets with owners exist (`/budgets`), but the approval lifecycle does not. **Partial revival (Q62): the read-only budget-vs-actual VIEW is FE8** — the lifecycle engine stays unmodeled. | TOPDOWN GC-FIN-CONTROL |
| **Formal data-subject rights + retention/disposal engine** — Know/Correct/Delete requests, retention schedule, legal-hold | Handled manually; a subject request has never been received. Only stale-membership auto-purge (M3) stays in scope. | TOPDOWN GC-DATA-RIGHTS · Q17 |
| **Data-security ops** — 2FA/backups/unique-accounts/no-remote-access | Handled externally / already in the infra repo (AWS). Not app work. | Q18 |
| **Financial-controls enforcement** — COI/kinship engine, segregation-of-duties enforcer, threshold *blocking* | Replaced by a flag→human-checkoff→audit model (Q14); the app records/routes, humans enforce. | Q14 |
| **Scholarship cap engine** — 20%/50% caps, budget-line automation | Board decides case-by-case, each unique; fine as-is. The request records WHICH ask it is (`scholarshipRequestKind`); the cap/budget engine stays unmodeled. | Q25 |
| **Facility/shop/incidentals fee build** | Fees live in Shopify, paid by a few folks; no app build needed. | Q25 |
| **Payment-plan Shopify flow** | Payment plans handled directly in QuickBooks; not building a Shopify flow. | Q25 |
| **M9 — Corporate / Org-Partner membership** | Not needed in a real timeframe (Q33). | Q33 |

## Dropped — not doing it

| item | why dropped |
|------|-------------|
| **M2** — membership state-maintenance cron | #1226 closed as not planned: the Board wants the dashboard, not the cron, and the dashboard ships at `membership-audit/compliance`. |
| **CM4** — cascading list cleanup on program/membership removal | #1297 closed as not planned: absorbed into the mailing-list sync (CM1). |
| **SA13** — primary-keyholder model | No primary keyholder is modelled, by decision (ATT-088: the last recorded keyholder stands in). #1437 closed as not planned. |
| **SA18** — background-check enforcement / grace-blocking posture | Decided warn-only: an uncleared check gates nothing except naming a program leader. #1453 closed as not planned. |
| **RB15** — `@sensitivity` classifications on vendored Prisma schemas | #236 closed as not planned: the premise is gone. |
| **RB21** — eliminate `dangerously_allow_all_data_access` | #1348 closed: the flag no longer exists anywhere on `main`. |
| **Capped↔uncapped Shopify auto-sync** | Superseded by claim-first seats: Shopify stock is no longer written (`docs/in-design/CLAIM_FIRST_PROGRAM_SEATS.md`; `checkin-app/src/lib/programs/storeSwitch.ts`). |
| **RB19** — pentest email-enumeration oracle | Verified not exploitable; no code change needed. |
| **SA2** — wipe polluted blanket background-check data | Obsolete: no pre-import polluted rows remain. The live per-adult stamp defect shipped separately (#1470). |
| **"Supplier affirmation"** slice of background-check automation | Not a real feature: the background-check supplier is PDF-only, with no API to affirm against. |

**Household archive — SHIPPED, removed from buckets:** **M4** archive family (#1228) · **M19** archived households hidden from active views (#1232). The Board archives and unarchives a household, and a member's sign-in unarchives it unless its membership is denied; archiving is refused while anything still ties it to the organisation, and an archived household refuses every change. The owner's rulings superseded the interview's two-state model (invalid/duplicate vs idle/aged-out, self-reactivation). List unsubscribe on archive stands: archiving a household, like a denial, records a newsletter OUT for every member of that household, and an un-archive re-adds no one (`docs/in-design/MEMBERSHIP_SYNC.md` §2.3). It takes effect with the mailing-list sync (CM1).

## Epics (span buckets)
- **E-PROGRAM-INSTANCE** — P1 phases 2–5 + dependents (P5, P10, P24, P31). IN-DESIGN. Independent of rollover: a program that uses instances is never rolled over (P25).
- **E-MAILING** — CM1, CM2, CM3, CM6, CM10 (Google-Group foundation + rules). Gated on CM1, which is gated on rollover (P25, #1248).
- **E-BG-AUTOMATION** — SA3, SA4, SA11. Per-adult stamps (#1470) and self-attest (#2779) shipped; the annual cohort-open sweep was retired (#3736).
- **E-MEMBERSHIP-LIFECYCLE** — M1, M3 (state + maintenance). M5's cascade shipped as listing program ties for the Board (#2877).
