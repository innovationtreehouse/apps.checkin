# Critical User Journeys — the full picture (what exists / what doesn't)

> **Provenance:** validation evidence (chip outputs, file:line-cited code checks at base `5528270d`, raw GH dumps) lives in `backlog/sources/` on branch `claude/checkin-backlog-baseline-b0ef5a` — not copied here. Chip ids (V1–V7, A–H) and `sources/...` paths refer to that branch.

Digestible companion to INDEX. Two views (owner wants both):
- **Part A — Persona journeys:** each persona's end-to-end path to success.
- **Part B — Flow-to-success & oversight:** the systemic loops + the **audit / breakage / exception / review screens** that no single persona owns (these are what persona-only designs kept missing).

**State tags** (verified against live code by chips V1–V7):
`✅ EXISTS` · `🟡 PARTIAL` (+gap) · `❌ MISSING` (+INDEX id) · `⛔ OUT` (ruled out of SW) · `🅿️ PARKED-PR` (#nnn, scope source) · `❓ TO-VALIDATE`

Status: **ALL 7 chips folded (V1–V7).** Every step tagged vs live code at base `5528270d`. No ❓ remain in Parts A/B. **Extraction rounds 1–4 (2026-07-22)** added ❌ steps from owner walkthroughs (shirt/add-on offers, trips, FIRST registration, waivers, rollover, alumni, prospect path, calendar feed, sponsorships, statement recon, budget view, metrics, todo board, cert visibility/upgrade) — these are captured wants, NOT code-validated absences (they're net-new by construction).

**Authoritative lifecycle source:** `docs/generated/lifecycle/{membership,enrollment}.md` are auto-generated, drift-checked state machines (from `src/lib/lifecycle/machineSpecs.ts`). They are MORE reliable than any validation chip — where a chip's tag conflicts with these machines, **the machine wins.** Membership PROCESS machine = INTAKE→…→ACTIVE/BLOCKED/ARCHIVED (application/renewal only; does NOT model ongoing grace/inactive — that's the M1 gap). Enrollment machine = UNENROLLED→PENDING_UNPAID→ACTIVE + scholarship-hold + capacity-decrement.

---

## Part A — Persona journeys

### A1. Prospective family → active member (onboarding)  [bucket M/SA]  — validated V1
0a. ❌ Pre-membership: prospect logs in, subscribes to newsletter, gets program notifications; open house on public calendar (`CM14`)
0b. ❌ Preview the membership agreement as view-only PDF without triggering Zoho Sign (`M20`)
1. ✅ Intake application
2. ✅ Board pre-designation of volunteer household — but drives **dues only**, NOT skip-review→payment (that's a separate `bgFresh` path)
3. ✅ Contract sent + signed (Zoho, embedded)
4. ✅ BG sent + check started (marked on the person: self, a household lead, or any background-check reviewer; no Averity API)
5. ✅ BG review (2-of-N, anti-collusion gates, board override w/ COI gate)
6. ✅ Reviewer volunteer bit (does NOT gate payment — review runs in parallel)
7. ✅ Payment via Shopify (member vs volunteer price + discount code)
8. ✅ Webhook validates payment→activation (HMAC + variant-id check; H2 no-item → stays PENDING + board alert). NOTE: the webhook does not check volunteer discount-code entitlement; by rule, anyone holding the code can redeem it, and the daily reconcile flags unentitled use (`DISCOUNT_UNAUTHORIZED`)
9. 🟡 Post-activation fan-out: welcome/congrats ✅ · **mailing-list `CM1` ❌ + badge-print `AT11` ❌ NOT wired to activation**
10. ✅ 18+ student BG trigger on activation (`SA1` Trigger C)
11. ✅ Scholarship/payment-plan request — the **ask** is now modeled distinctly (`scholarshipRequestKind`: SCHOLARSHIP / PAYMENT_PLAN / UNSURE, stated by the family, shown on the queue); the **grant** still rides the board payment-plan-certify override, and granted terms stay out of the app by decision

### A2. Returning family (annual renewal)  [bucket M]  — validated V1
1. 🟡 Board's "open renewals" button OPENS the process ✅ (Board ruling B6, 2026-10-27: no scheduled run) but **auto-reminder SEND is gutted** (`renewalReminderSentAt` write-never — `CM5`); manual outreach only. ✅ A household lead also opens their own renewal from Membership ("Renew") whenever none is open for the live year: lapsed after the boundary, or in the window with none opened or the Board's closed
2. ✅ Login yellow "renew by…" banner
3. ✅ Renewal by session userId — no email lookup (anti-enumeration)
4. ✅ BG re-trigger if stale (29mo = board `bgRecheckMonths`, `SA5`)
5. 🟡 Renewal payment reuses Shopify — no in-app Aug-15 date-windowed discount (it's a Shopify coupon)
6. ❌ Nonpayment tolerance → Sept 30: **no grace/lapse/auto-revoke** ("manual admin action" only) → `M1` (DECISION: lapse is the Board's revoke)

### A3. Household lead (ongoing management)  [bucket M]  — validated V1
1. ✅ Add/edit household members
2. ✅ Emergency contacts
3. ✅ Trusted adults (`SA8`)
4. ✅ Address (`M12`)
5. ✅ View membership status
6. 🟡 BLOCKED recovery (`M16` — left-rail alert only, no right-column card)
7. n/a household-merge (doesn't exist; M18 is the **person/record merge** #1103, confirmed)
8. ✅ Archive family — a Board act, not the lead's
9. ❌ Set/maintain each person's t-shirt size (+staleness re-confirm, `P21`)
10. ❌ See own family's tool certs (`SA9`)
11. ❌ Re-read the membership agreement PDF (`M20`)
12. ❌ Policy library — policies/bylaws linked in-app (`CM13`)

### A4. Program leader  [bucket P/GC-ROLES]  — validated V2
1. ✅ Assigned to program — `Program.leadMentorId` FK + `ProgramVolunteer{isCore}` join
2. 🟡 Create program ✅ (`api/programs` POST + `program-ops/new`) — but **ProgramInstance tier 🟡** (`P1`: phase 1 #1807; phases 2–5 in design)
3. ✅ Set capacity/fee/dates (create form + PATCH; `Program.orgMemberPriceCents`/`nonOrgMemberPriceCents`)
4. ⛔ Assign keyholder per event (manual by design)
5. ✅ Assign 2nd volunteer (`ProgramVolunteer` join) — recruitment/comms itself is AT domain
6. ✅ Enrollment mgmt — lead can **remove**, and **reserve** a place the family then confirms (`docs/architecture/PROGRAM_ROLLOVER.md`); only self/household-lead/board/sysadmin complete an enrollment
7. 🟡 Attendance **inbox** ✅ (`programs-i-lead/attendance`, bare `/programs-i-lead` lands here) — full **roster+contact+CSV** read surface ❌ (`P20`, parked PR #964)
8. 🟡 Volunteer hours = residual present-but-not-enrolled, **not** derived from `VolunteerDesignation` (`AT4`); no leader hour surface
9. ❓ Approve expenses (household-COI flag) — finance domain, deferred to V5
10. ✅ Copy program year-to-year (`P9`, #156)
11. ❌ Archive/un-archive program (`P5`) — archive the instance, not the program; waits on `P1`
_Extraction adds (2026-07-22):_
12. ❌ Shirt-gap dashboard for shirt-issuing programs (`P22`)
13. ❌ Add-on offers w/ deadline — shirts, comp meals (`P23`)
14. ❌ Cross-program org events on multiple calendars (`P24`)
15. ❌ FIRST external-registration tracking incl NH+TX (`P26`)
16. ❌ Trip mode — time-boxed roster/emergency/allergy access (`P27`)
17. ❌ "Requires waiver" enrollment gate (`P28`)
18. ❌ Budget-vs-actual per-program view (`FE8`)
19. ❌ Publish to public Google Calendar w/ cancellation/move display rules (`P14`)
20. ✅ Team year-over-year rollover — leader carries over the previous run, families confirm by a shared deadline, board prices the next run (`docs/architecture/PROGRAM_ROLLOVER.md`)

### A5. Volunteer  [bucket AT]  — validated V3
1. 🟡 Designated (`VolunteerDesignation` model exists but **not consulted for hours**)
2. ✅ Assigned to program instance (`ProgramVolunteer` join drives event association)
3. 🟡 Hours derived (`AT4`) — **residual split**: anyone present who is NOT an active `ProgramParticipant` is bucketed "volunteer"; VolunteerDesignation/ProgramVolunteer never consulted for the split
4. ✅ Self-correct own hours (`AT5`, #1256)
5. ⛔ Manual hour entry — no hour-entry route; only visit insert (self) / synthetic visit (lead/board)
6. ❌ Org task/todo board — see + claim "what the Treehouse needs done" (one-time + repeating, `PL16`)

### A6. Participant / youth  [bucket P/AT]  — validated V2+V3
1. ✅ Enroll (self / household-lead lookup); public UI
2. 🟡 Youth enrollment rules (`P16`, #167 closed) — age gate **enforced** ✅ (`checkProgramAge`, min/max as-of start, declared-adult/no-DOB handled); youth-specific slot-reserve/parent-notify/limit ❌ (not built; no INDEX row)
3. ✅ Check-in / out
4. ✅ Insert own past visit — `attendance/manual` forces `personId=self` (never from body), backdate allowed by design, audit-logged CREATE
5. ✅ Edit an inserted visit (`AT3`, #1254; `AT5`, #1256): **user self-edit ✅** (PATCH/DELETE `attendance/manual/[id]`) · **staff edit ✅** board/sysadmin PATCH/DELETE `facility/visits`, refused for their own household and for an archived one (⚠️ UI page gates sysadmin-only but API allows board too — role discrepancy) · **lead/ops add-for-others ✅ scoped** (per-session correction via `PATCH events/[id]` `manualEditAttendance`, or live `scan`) — but **no arbitrary-past-time insert for others** exists
6. ❌ Waiver-gated enrollment where the program requires one — camps (`P28`)
7. ❌ Age-out → alumni pipeline (`M21`; the compliance page lists a returning mentor who needs a check)

### A7. Keyholder / front-desk (kiosk)  [bucket AT]  — validated V3
1. ✅ Open facility — open means a keyholder is present (`safety.facilityOpen`); a kiosk badge with no keyholder in still checks in, marked "no keyholder" (cleared by a keyholder IN within 10 min); web/manual check-in still blocked when `activeKeyholders===0`
2. ✅ Check people in/out — `POST /api/scan` toggles presence, per-participant advisory lock
3. ✅ Presence board — `getFullAttendance` roster+counts+safety (privileged ships DOB/phone/EC, kiosk display-only); never blank while anyone is inside; no-keyholder visits shown under a "facility closed" banner
4. ✅ Cert-level display — kiosk cert grid (PII-minimized, #329 pattern)
5. 🟡 Two-deep tracking (`AT6`, accepted shortfalls) — **display flag only, no enforcement** (`isTwoDeepViolation` red banner; no block on last adult leaving, no 60s delay). Unknown DOB fails closed (#300)
6. ✅ Keyholder-count warning + forced signout on close — last-keyholder double-badge (≤12s) → `closeAllOpenVisits` SYSTEM sweep marks every open visit departed. (race fixed, `AT9`/#254)
7. ❌ Allergies visibility (`SA7`: decided, keyholders see; unbuilt) — not in `getFullAttendance` select

### A8. Tool certifier  [bucket Tools]  — validated V4
1. ✅ Certifier status (`ToolStatus.level = MAY_CERTIFY_OTHERS`; cert reads public-by-design)
2. ✅ Grant/change tool level — a level below certifier is set only by a certifier on that tool, whatever other roles the caller holds; ladder ceiling enforced (a tool-certifier may NOT mint `MAY_CERTIFY_OTHERS`; only board/sysadmin can; only the Board changes a certifier's level); audit row on every upsert. Making someone a certifier is refused unless their birth date shows they are 21 or over, or they are declared over 25. Two warnings, neither a refusal: naming a certifier whose background check isn't current (`gatePositionCheck`), and lowering the last certifier who can act on the tool
3. ✅ Certifier ∈ member-family (`M15`, built) — `POST /api/shop/certifications` refuses unless the **certifier** belongs to an active member family (sysadmin/board exempt), and refuses raising or setting a first level unless the **target** does too; lowering a target's level is allowed whatever their household's standing (`isActiveOrgMember`, `route.ts`). Unit and flow tests cover both refusals and the lowering
4. ✅ Cert display in shop
5. 🟡 Oversight: no revoke/expiry review surface — downgrade is just a lower-level POST + audit; certs never expire (**deliberate** — Q72)
6. ❌ Cert-upgrade request queue — member proposes upgrade, tool's certifiers tagged to review (`SA10`); member-facing cert visibility is `SA9` (A3-10)

### A9. Board / admin (oversight)  [bucket M/RB/PL]  — validated V7
1. ✅ Review applications + reset — board/sysadmin queue (PII field-stripped per role); `review-override` → `boardResetReview()`
2. ✅ Manage roles (`RB17`, #161/#1150) — `GET/PATCH /api/roles` dual-writes PersonRole + legacy mirror. Not a security hole (PersonRole un-bound, no row-leak)
3. ✅ Board settings (fees/BG months/membership) — gated at layer + stricter per-page. ⚠️ feeds `RB7`: `/api/admin/localization` is sysadmin-ONLY while other `/api/admin/*` routes are sysadmin|board — same prefix, two "admin" defs
4. ✅ Admin edit household (remediation) — `PATCH households/[id]`, audit row per change
5. ✅ Board contact directory — keyholders get `keyholders:pii` (name/email/phone), deliberate owner-confirmed grant; dob/googleId never enter
6. ✅ "Who hasn't paid" — the Board revokes a household for "payment lapsed" at `membership-ops/households`; `M1` (DECISION: lapse is the Board's revoke)
7. ✅ Delete-DOB action (`SA6`, #1165)
8. ✅ Denied/barred enforcement (`GC-BARRED`) — `status=DENIED` dual-enforced (claims strip every flag + middleware `/access-denied`), **re-synced every ≤15min** (not at token expiry), fail-closed on missing account; deny-guard refuses a household containing a board member. Note: **REVOKED does NOT block login** (only DENIED)
9. ❌ Annual org metrics report — family/participant/volunteer counts + hours, the numbers hand-built every year (`PL15`, READY-FOR-DEV)

### Finance / ops — 7 distinct journeys (A10–A16)  [bucket FR/FE/FD/CI + GC-QB]  — mostly PORT from Inventory monorepo; depth per `sources/inventory_capabilities.md`; checkin side validated V5
_Finance is **not one persona journey** — it's 7 Inventory apps, each its own state machine with its own exception/queue screen (those queues are the "missed oversight surfaces"). **The PORT gap is specifically receipts (A10) / catalog (A11) / inventory (A12) / expense→QB (A13) / donations (A14) / hours-alloc (A16)** — 26 of 33 steps ✅, 2 🟡, 5 ❌ (`FR8`, `FD3`, `FD6`, `FD7`, `FE7`). Every "exception:" line is a distinct screen; each app is separately ownable + shippable._
_**But payment-reconciliation is NOT a gap** — V5 found checkin already ships an undocumented, mature **`finance-ops/`** domain around Shopify payment truth (see A15 + B1): an 11-kind `PaymentException` state machine, daily cursor reconciler, bidirectional match-audit, reversal webhooks, board-alert, and resolution screens. Expenses, in-kind gifts and Shopify payouts post to QuickBooks (`packages/expense/src/lib/expense-qb-poster.ts:236`, `packages/bulk-donation/src/lib/in-kind-poster.ts:418`, `packages/income/src/lib/outbox.ts:353`); A16's hour journals stay `FE7`. `@checkin/money` (`formatCents`/`dollarsToCents`) is already a **live shared dependency** between checkin and the Inventory monorepo — the port isn't purely future. Reframe (owner): receipt toil = **inventory cataloging** (thousands of receipts) NOT reimbursement (~10/yr) — high-volume driver is card-receipt intake, so A10-5's upload cap matters: 10 MB per file, 200 lines per receipt._

### A10. Receipt intake  (receipt-app)
1. ✅ Upload receipt jpg/gif/pdf/text + blob store (#1265) — `packages/receipt/src/services/receiptService.ts:960`, `packages/receipt/src/lib/insert.ts:92`
2. ✅ **Duplicate detection** (file-hash) → `duplicate_flagged` → **human-clear queue** (exception screen) (#1265, #2461) — `packages/receipt/src/lib/receipt-flow.ts:102`, `packages/receipt/src/workflows/receipt.machine.ts`
3. ✅ OCR extract lines/price/qty/supplier/tax/shipping (ocr-function; interim = manual entry) → exception: **retry-OCR** (#1266) — `packages/receipt/src/workflows/receipt.machine.ts`, `packages/receipt/src/services/receiptService.ts:1145`
4. ✅ Financial approve/reject queue + submitter review + reimbursement + discard/resubmit/restart-flow (#1267, #2543) — `packages/receipt/src/services/receiptService.ts:1176` approve, `:1192` reject, `:1320` submitter confirm, `:1398` reimbursement, `:1165` discard, `:1310` resubmit, `:1470` restart; `/finance/review`
5. 🟡 Carried Inventory-UNFINISHED gaps: manager-notify on new receipt (#3) is a nav count only (`packages/receipt/src/services/receiptService.ts:1649`), no email; no INDEX row · upload size / line-count cap ✅ (#7) — 10 MB file (`packages/receipt/src/lib/file-type.ts:2`), 413 past 11 MB body (`packages/receipt/src/routes/_shared.ts:7`), 200 lines (`packages/receipt/src/lib/schemas.ts:9`)
6. ❌ **Card-statement ↔ receipt reconciliation** — "which transactions still lack a receipt" chase list (`FR8`, NOT in the port; today by hand + QB reconcile)
7. ✅ Submitter-visible reimbursement status ("did I get paid back?") — "My receipts" (`FR3`, #1267)

### A11. Catalog identify  (global-catalog-app)
1. ✅ Item/GTIN catalog + categories (archive/unarchive lifecycle) (#1286) — `packages/global-catalog/src/routes/items.ts:119`, `packages/global-catalog/src/routes/categories.ts:63`
2. ✅ ItemReference vendor-alias 3-pass matcher (many aliases → one GTIN) (#1286) — `packages/global-catalog/src/services/referenceMatchingService.ts:55`
3. ✅ Reference proposals submit/approve/reject + supersession dedup (#1286) — `packages/global-catalog/src/services/proposalService.ts:42`, `:98`, `:118`, `:191`
4. ✅ **Reference-conflict resolution queue** (exception screen) (#1286) — `packages/global-catalog/src/services/conflictResolutionService.ts:63`; `/catalog/reference-conflicts`
5. ✅ **Provisional part allocation** — sequence + approve/reject/map-to-existing (exception screen) (#1286) — `packages/global-catalog/src/services/provisionalGtinService.ts:51`, `:87`, `:177`, `:205`; `/catalog/provisional-items`
6. ✅ Conversion challenges (shrinkflation — forward-only unit-factor change) (#1286) — `packages/global-catalog/src/services/conversionChallengeService.ts:29`

### A12. Inventory load  (local-inventory-app)
1. ✅ OrgItem + locations (create/reassign) (#1287) — `packages/local-inventory/src/lib/services/locationService.ts:17`, `:72`; `packages/local-inventory/src/lib/services/inventoryService.ts:97`
2. ✅ Receive queue + fulfill; delta-apply in/out per location/owner + inventory log (#1271, #1287) — `packages/local-inventory/src/lib/services/receiveQueueService.ts:47`, `packages/local-inventory/src/lib/services/inventoryService.ts:19`; `/inventory/inventory-log`
3. ✅ **Inventory merge-conflict detection + resolution queue** (exception screen) (#1287) — `packages/local-inventory/src/routes/provisional.ts:14`, `:21`; `/inventory/merge-conflicts`
4. ✅ Provisional-item resolution (consumes catalog org-events) (#1287) — `packages/local-inventory/src/lib/services/orgEventConsumer.ts:141`, `packages/local-inventory/src/lib/services/provisionalItemService.ts:441`

### A13. Expense → QuickBooks  (expense-app)  [`GC-FIN-CONTROL` + `GC-QB`]
1. ✅ Expense + line model, **owner-approval per line** (#1272) — `packages/expense/src/services/approvalService.ts:139`
2. ✅ Tiered approval per procurement policy (chip H tiers) + tax/COI flags: approve/reject/assign-owner/finance-assign/**raise-exception** (#1272) — `packages/expense/src/lib/signoff.ts:122`, `packages/expense/src/lib/threshold-rules.ts:17`; tax `packages/expense/src/services/taxApprovalService.ts:19`; COI `packages/expense/src/lib/signoff.ts:313`; `packages/expense/src/services/approvalService.ts:195`, `:253`, `:316`
3. ✅ QB account mapping (rules → one account/line, no category splits by design) (#1274) — `packages/expense/src/lib/account-rules.ts:20`; `/expense/account-mapping`
4. ✅ **Expense holds + resubmit; MULTIPLE_MATCHES hold** (exception screen) (#1274) — `packages/expense/src/services/holdService.ts:81`, `packages/expense/src/lib/expense-qb-processor.ts:204`
5. ✅ Capital review + depreciation-cycle designation (#1272, #1901) — `packages/expense/src/services/capitalReview.ts:70`, `:94`; asset-sticker reminder is `FE4`
6. ✅ Post to QuickBooks from the expense and line rows → **QB sync-failure/ambiguity queue** (#1274, #1276) — `packages/expense/src/lib/expense-qb-poster.ts:236`, `:569`; `packages/expense/src/services/qbMatchService.ts:242`; `packages/expense/src/lib/expense-qb-drift.ts:35`

### A14. Donations intake  (bulkdonation-app)  [`GC-DONOR`]
1. ✅ Benevity CSV import + parse → Transaction rows (blob retained) (#1280) — `packages/bulk-donation/src/lib/csv-parser.ts:362`, `packages/bulk-donation/src/services/uploadedFileService.ts:35`
2. ✅ Owner + org-level assignment → **unassigned queue** (exception screen) (#1280) — `packages/bulk-donation/src/services/transactionService.ts:66`, `:79`, `:163`; `/donations/unassigned`
3. ✅ Comment-rule engine (auto-classify by comment) (#1280) — `packages/bulk-donation/src/services/uploadedFileService.ts:90`, `packages/bulk-donation/src/services/transactionService.ts:117`
4. ✅ **Disbursement holds + resubmit** (exception screen); GL AccountMap (#1281) — `packages/bulk-donation/src/services/disbursementService.ts:31`, `:49`; `packages/bulk-donation/src/services/accountMapService.ts:29`
5. 🟡 In-kind / cash / Shopify-donation intake — in-kind ✅ (#1270, `packages/bulk-donation/src/services/manualInKindService.ts:72`); cash/check and Shopify donations `FD3`
6. ❌ Donation-receipt send (acknowledgement) (`FD3`; no template in `checkin-app/src/lib/email-templates/registry.ts`)
7. ❌ Year-end per-donor giving statement (`FD7`)
8. ❌ **Team sponsorship intake** — company sponsors a specific team, often by check; record + receipt + allocate to that team (`FD6`)

### A15. Income reconcile  — ✅ SUBSTANTIALLY BUILT (checkin-native, not a port) — validated V5
_Exists as membership/program **payment** reconciliation, not generic income/GL._
1. ✅ Shopify **order** import ✅ (`shopifyRead/client.ts` read-mirror + `finance-ops/s-read/sync` + cron `reconcile-shopify`); **payout import ✅** (#1283) — `packages/income/src/lib/outbox.ts:353`; `/income/payouts`
2. ✅ Order matching + **unmatched queue** — `finance/reconcile.ts:530 runReconcile()` (forward+reversal, cursor-driven, idempotent) → `UNMATCHED_ORDER`/`NO_ITEM`/`AMOUNT_MISMATCH` PaymentException; completeness audit `matchAudit.ts` (MATCHED / TRACKED_EXCEPTION / UNCLAIMED_PAID / ACTIVE_WITHOUT_PAYMENT)
3. ✅ Conflict-resolution **screen exists** (`finance-ops/payments` — OPEN/ACKNOWLEDGED (claimed)/RESOLVED); **QuickBooks reconciliation ✅** (#1283) — payouts matched to QuickBooks deposits, `packages/income/src/services/reconciliationService.ts:57`; `/income/reconciliation`

### A16. Program-hours finance + orchestration glue  [`GC-PROGRAM-FINANCE` + workflow-mapping-app]
1. ❌ Volunteer/program hours → QB expense allocation (allocation only, not payroll). Concretized (`FE7`): base per-hour shop fee (+surplus for shop-users) → each program's P&L as **monthly QB inter-class journals**; checkin has the hours, needs rates + rules
2. ✅ Orchestrator (receipt mapping, `/inventory/receiving`): received-receipt queue + line-status tracking; line→GTIN associate (optimistic), propose-reference, mark-non-inventory, list a vendor as non-inventory (its receipts arrive with every line non-inventory and skip the queue); apply/retry-apply/proceed — ported as the workflow-mapping library, which checkin calls in-process; only the transport changed. Correcting an already-applied receipt is a hand fix outside receiving (stock on the org inventory page, money by finance), not a receiving step.

---

## Part B — Flow-to-success & oversight (the cross-persona screens)

_For each loop: does the whole thing close, and can staff SEE/FIX it? These oversight/exception/breakage screens are what persona-happy-paths miss._

### B1. Money loop (purchase → QB)  [FR/FE/CI/QB]  — mostly PORT; per-stage detail in A10–A16
- ✅ Happy pipeline: purchase → receipt intake → OCR → catalog-match → tiered signoff → inventory-load → expense → **QB post** → income-recon → **reconcile vs 3yr QB history** → drift detection (A10–A14; income post `packages/income/src/lib/outbox.ts:353`, #1283; history import `packages/receipt/src/services/importService.ts:33`; drift #1276)
- **The oversight/breakage view is a stack of distinct exception queues** (each a screen):
  - ✅ receipt **duplicate-flag clear queue** · ✅ **retry-OCR** · ✅ discard/resubmit/restart-flow (A10-2–4)
  - ✅ catalog **reference-conflict queue** · ✅ **provisional-part allocation queue** (A11-4–5)
  - ✅ tiered **approval/exception queue** (`GC-FIN-CONTROL`, procurement tiers) + tax/COI flags (A13-2)
  - ✅ inventory **merge-conflict resolution queue** (A12-3)
  - ✅ expense **holds / MULTIPLE_MATCHES queue** · ✅ **QB sync-failure/ambiguity queue** · ✅ capital/depreciation review (A13-4–6)
  - ✅ donations **unassigned queue** · ✅ **disbursement-hold queue** (bulkdonation) (A14-2, A14-4)
  - ✅ **payment reconciliation is BUILT** (checkin-native, not port): `finance/reconcile.ts` runReconcile → 11-kind `PaymentException` (PAID_WHILE_BLOCKED, NO_ITEM, UNMATCHED_ORDER, AMOUNT_MISMATCH, REFUND, CHARGEBACK, ACTIVE_WITHOUT_PAYMENT, …) → board-alert (`notifyBoardPaymentException`: CRITICAL=immediate email, WARN=red-dot) → **resolution screen** `finance-ops/payments`; reversal webhooks (`webhooks/shopify/reversals`); match-audit completeness (UNCLAIMED_PAID / ACTIVE_WITHOUT_PAYMENT); PENDING_HOLD_FAILED handled at `finance-ops/shopify-holds`. Shopify payout import ✅ (#1283) — `packages/income/src/lib/outbox.ts:353`; `/income/payouts`
  - ❌ **rent / recurring non-receipt expense path** (no receipt to OCR; no INDEX row) · 🟡 audit trail on every step — per-library audit logs (`packages/receipt/src/services/receiptService.ts:1757`, `packages/expense/src/lib/audit.ts`, `packages/bulk-donation/src/repositories/audit.ts`, `/inventory/receiving/audit-log`); not checked per step
  - ❌ card-statement↔receipt chase list (`FR8`)
  - ❌ budget-vs-actual per-program view, semi-rolling (`FE8`)
- Reframe (owner): receipt toil = **inventory cataloging** (thousands of receipts) NOT reimbursement (~10/yr) → the high-volume driver is card-receipt intake, so the #7 upload cap matters: 10 MB per file, 200 lines per receipt.

### B2. Membership lifecycle loop  [M/SA]  — validated V1
- 🟡 application → activation ✅ (closes fully) → lapse is the Board's revoke (`M1`, DECISION)
- Oversight/breakage: ✅ payment-lapse revoke (`membership-ops/households`) · ✅ **orphaned-payment reconcile queue DOES exist** (V5 corrects V1's understatement): `PaymentException` engine + board-alert + resolution screen `finance-ops/payments` — an actionable queue, not just a log → **narrow item D21 = BUILT** (close it); the broad **`PL1`** aggregate-exception-queue stays open (payment-exception slice now covered, but stuck-processes + failed-sends still live on separate screens) · 🟡 stale-application purge (`M3` — manual archive exists, no auto-purge) · 🟡 BLOCKED contradiction (`M16`)
- **Real oversight surface FOUND (would've missed on happy pass):** `lifecycle-reconcile` cron + `system-status/lifecycle` board page report off-diagram rows — BUT only catch illegal flag combos, **not legitimately-stalled in-flight rows** (5 soft-stick states have no time-based exit). Exception signals are fire-and-forget (log-only). See `sources/cuj_validation_v1_error_paths.md`.

### B3. Program → attendance loop  [P/AT]  — validated V2+V3
- Happy chain: create ✅ → enroll ✅ → capacity-reconcile(Shopify) 🟡 → attend ✅ → infer hours 🟡 → **correct ❌**
- **Enrollment state machine is FULLY BUILT** (surprise upside): all 11 transitions in `enrollmentState.ts` map to live code — scholarship seat-hold (−1 Shopify, released exactly-once), COI-gated approve/deny, PENDING_HOLD_FAILED reconciliation with a dedicated board **screen** (`finance-ops/shopify-holds`), grace-expiry cron. Staff CAN see & fix the hold ledger.
- Oversight/breakage:
  - 🟡 **`T7` non-payment "kick" = machine↔code DRIFT** — the drift-checked machine declares auto-delete→UNENROLLED, but the live cron **only warns household (day 1/3/6) + board digest (day 7+); NO auto-removal** ("removal is a human action"). No persistent overdue-unpaid dashboard → feeds `M1`.
  - ✅ auto-close enrollment at capacity (`P4`, #82)
  - ❌ waitlist (`P3`) — no model, no code
  - ✅ Shopify capacity reconcile (`P7`, #1345) — a capacity edit or a reopened store sets Shopify stock; a closed store holds it at zero (claim-first)
  - ❌ attendance ambiguity resolution (`AT2`) — association is deterministic single-match, no resolver
  - ✅ **hour-correction review screen** (`AT12`, #1258). Also `AT5` self-correct ✅ (#1256)
  - ❌ Shopify empty-category warnings (`P6`) — `sync-shopify` is checkout-repair, not category reconcile
  - ❌ event-cancel notifies registrants (`CM11`) — cancel `deleteMany` RSVPs + nulls Visit links **silently** (surfaces here, B4 domain)
  - ✅ hygiene: synthetic (SYSTEM) visits excluded from building-hours, so lead "mark present" doesn't inflate measured hours

### B4. Comms / mailing-list loop  [CM]  — validated V6
- ❌ **Entire mailing-list loop absent at all 3 levels** (no write/viewer/review) — but now **IN-DESIGN**: `docs/in-design/MEMBERSHIP_SYNC.md` v3 (#3685), covers the engine (`CM1`), coverage-drop detection (`CM2` rescoped — warn-only, no auto re-add), ghost detection (`CM3`), boundary cleanup (`CM4` dropped: absorbed into `CM1`). Under-13 on lists: decided 13+ for now (SYNC-1). Was the weakest column; now the best-designed unbuilt one.
- Oversight/breakage:
  - ✅ **email deliverability/bounce (`CM7`, #928)**: Svix-verified Resend webhook stamps `Person.emailUndeliverableAt`; nothing is sent to a flagged address until it is corrected or the flag is cleared from the System Status Problems list, which lists each one; household broken-email badge; nav red-pill count. Gap: no per-message bounce history
  - ✅ **email send-failure queue** — `IntegrationErrorLog` → **Link Status** panel with mark-resolved/reopen (the one mature exception-review surface)
  - ❌ **event-cancel notifies registrants (`CM11`) — silent data loss**: cancel txn `deleteMany` RSVPs + deletes event, **no email** (#472)
  - ❌ staleness auto-notification (`PL14` parked #958) — only a login-time in-app `RenewalBanner`; no nudge cron, no board digest
  - ❌ **renewal-reminder engine (`CM5`) CONFIRMED GUTTED (write-never)** — the board's open-renewals button opens PENDING_RENEWAL but sends zero email (test asserts "the machine never emails"); A2.1's ~Jul-15 reminder does NOT send. _(owner: out-of-scope, external fix underway)_
  - ❌ per-program Google Groups auto-managed (team list; parents/mentors lists future; Slack variant) — group addresses as Program fields (`CM6`)
  - ❌ checkin→public Google Calendar feed w/ **cancellation/move display rules** (`P14`)
  - ❌ policy library (`CM13`)
  - ❌ prospect newsletter/program-notify path (`CM14`)

### B5. Safety / BG loop  [SA]  — validated V4
- Happy chain **FULLY BUILT**: obligation-open (per-person PERSON_BG triggers, idempotent+locked) ✅ → check started (on the person: self, a household lead, or any background-check reviewer) ✅ → **2-of-N distinct-reviewer review with anti-collusion** (not-own-household, no double-attest, no shared-household co-reviewer; system never sees the check) ✅ → REJECT→ the review waits for a second reviewer, the application carries on by check date; a second REJECT ends the date ✅ → clearance (2nd APPROVE, per-adult, one check never satisfies another) ✅ → board override w/ COI gate ✅ → renewal re-check (`SA5`, 29mo, enforced at renewal) ✅
- **Warn-only posture (by design):** an un-cleared PERSON_BG obligation NEVER blocks check-in/renewal — surfaced, not gated (enforcement dropped: warn-only decided, `SA18`)
- Oversight/breakage:
  - ✅ **compliance dashboard** (board-only): `peopleNeedingBgCheck`, `peopleMissingDob`, household `STALE_BG`/`BG_AWAITING_REVIEWER`/`BG_DISPUTED`/`STUCK_BG_CLEARANCE` — the "can staff SEE it" surface for warn-only
  - 🟡 undecided rejections listed on the applications page with reset, revoke and deny; applications already BLOCKED keep the static red banner + override route; **no proactive escalation/re-notify** beyond one-time reviewer email on entry
  - ❌ **composition sweeps (`SA3`)** — no `NO_CHECKED_ADULT` / "household lost its only checked adult → youth uncovered" flag anywhere. Aged-up youth are listed on the compliance page only (no PERSON_BG opens at birthday; only program-attached); SA3-a composition-loss has zero coverage
  - ❌ **BG-alert cascade/escalation (`SA4`)** — no passive-drift escalation, no program-lead alerting, no re-notify
  - ✅/🟡 barred-persons gate (`GC-BARRED`) — modeled as `OrgMembership.status=DENIED` → single denied-login admission gate; caveat: no *per-person* barred registry independent of household status
  - 🟡 two-deep flagging (`AT6`, accepted shortfalls) — detection→board warning email (debounced 5min); **no hard block / 60s delay**. Unknown DOB fails closed (#300), as the BG verdict path does (DOB_MISSING never treated as cleared)

### B6. Audit & oversight (the "review-surface" gap)  [PL/RB]  — validated V6 (thesis CONFIRMED)
- ✅ audit-log **WRITE** (decentralized `auditLog.create` across ~10 routes; actions = CREATE/EDIT/DELETE/BECOME_ADMIN only, **no `reason` field**) → ✅ **VIEWER** (full filter/diff panel, sysadmin-only) → **purpose-built review surfaces mostly ❌**
- The recurring gap (writes exist, review surfaces don't):
  - ❌ PII-**read** audit (`PL2`) — enum has no READ action, no reason column; PII reads entirely un-audited
  - ❌ audit-log clickable links (`PL3`, #1151) — entity/actor rendered as plain text
  - ✅ hour-correction review (`AT12`, #1258)
  - 🟡 aggregate exception queue (`PL1`) — **dispersed, no unified screen**: Link Status (send-failures, resolvable) + Errors (read-only) + nav todo-counts (a *dispatcher* of counts, not one queue); stuck lifecycle processes live in per-domain pages
  - 🟡 system-status/health console — Health/LinkStatus/Lifecycle/Errors/Audit tabs exist; but **top health cards are cosmetic** (Quick Stats `--`, DB/RFID/"Last Backup" hardcoded green literals); config/version/s-read diagnostics ARE live

### B7. Identity / security loop  [RB]  — validated V7
- ✅ sign-in (Google/JWT; int↔string id boundary centralized after 2 prod incidents) → ✅ role/scope resolution (PersonRole→5 flags, SCOPE_BINDINGS per-row resolver, equivalence-tested) → 🟡 per-row visibility (`RB8`) → ✅ denied/barred block (see A9-8)
- 🟡 **`RB8` per-row visibility — field-strip is declarative + solid, but ROW ADMISSION is hand-rolled per route and HAS LEAKED** (#1134): registry only strips *fields*; *which rows* a caller sees is inline handler WHERE. Public-tier rows whose **mere existence is sensitive** (who attends / each enrollment/RSVP/Visit) can't be hidden by field-stripping — "only admission can," and hand-rolled admission has shipped real leaks. Fail-closed row-scope exists only for EmergencyContact
- Oversight/breakage:
  - 🔴 **admin-role ambiguity (`RB7`) — UNRESOLVED, security-sensitive**: 3 incompatible "admin" defs live (sysadmin-only / +board / +operations), no shared `isAdmin` helper, even *within* the `/api/admin/` prefix. A reviewer widening one gate has no canonical definition to check against
  - ✅ security-gate merge-blocking (`RB16`/#1133) — boundary isolation is a required check (CODEOWNERS on `src/security/**`, #1132)
  - ❌ cross-system identity reconciliation (`RB9`) — no Shopify/QB/Google identity-consistency job (`lifecycleReconcile` is state-machine, not cross-system). _(V7 aside "PaymentException model not yet built #1031" is **wrong** — V5 verified the model+engine+screen exist at `schema.prisma:1244`; it's merely not-yet-scope-bound `OPT_OUT_PENDING_ROUTE`, a different thing)_

---

## Validation chips
| chip | domain | tags journeys | state |
|------|--------|---------------|-------|
| V1 | Membership & Household | A1, A2, A3, B2 | ✅ folded |
| V2 | Programs & Enrollment | A4, A6, B3 | ✅ folded |
| V3 | Attendance & Facility | A5, A7, B3(attend) | ✅ folded |
| V4 | Tools & Shop + Safety/BG | A8, B5 | ✅ folded |
| V5 | Finance / Receipt / Inventory / QB | A10–A16, B1 | ✅ folded (26/33 ✅, 2 🟡, 5 ❌; A15 recon BUILT) |
| V6 | Comms + Platform/Audit/Oversight | B4, B6 | ✅ folded |
| V7 | Auth / RBAC / Roles / Security | A9(roles), B7 | ✅ folded |

Each chip: verify every ❓ step in its journeys against live code → `✅/🟡/❌` + one-line evidence (file:line). Output a fragment; orchestrator assembles.

**MANDATE (learned the hard way):** chips must validate the **NON-happy-path**, not just "does the feature exist." For each step, also tag the failure / exception / oversight surface — what happens when it goes wrong, and whether staff have a *screen* to see + fix it (vs buried in a log / nonexistent). A happy-path feature existing ≠ its failure/oversight path existing. Part B is entirely this; tag every oversight bullet.
