# Program Capacity & Scholarships

**Status:** Merged — PR #930 (`4cb5d1d2`), with #926 (`a86f3727`, request guarded to
PENDING) and #931 (`34a92fb7`, org-member snapshot at approval) on top.
**Product decisions:** 2026-07-06 (single-pool capacity, hold-ledger scholarship lifecycle).
**Statechart:** the enrollment trunk + scholarship parallel region are formalized as one
declarative machine — see `docs/generated/lifecycle/enrollment.md`. This doc (§1–4) is the Shopify/capacity
mechanics it builds on.

## 1. Shopify is the source of truth for program capacity

A program's enrollment capacity is not tracked as a separate counter in the app — it lives
in Shopify's own inventory for the program's public variant. `Program.maxParticipants` sets the
*initial* Shopify inventory at creation time and drives `PATCH /api/programs/[id]`'s
delta propagation, but from then on Shopify's `available` count for the variant is what's
authoritative — every seat-consuming or seat-returning event in the app moves it by a
delta, because Shopify decrements `available` itself as seats sell and the app doesn't
need to know that running total to stay in sync.

Every app-initiated stock change goes through ONE writer, `adjustProgramInventory`
(`lib/shopify/stock.ts`):

- **Owed first, then pushed.** The caller's delta is added to `Program.shopifyStockCarry`
  (what the app owes Shopify), then a push lands the whole carry.
- **One writer per program, no transaction across Shopify.** A push holds a short lease
  (`shopifyStockLeaseUntil`/`Token`, taken with one conditional update). Every booking is
  fenced by the lease token, and no DB transaction or connection is held while Shopify is
  called. A writer that finds the lease busy polls until its cap; the holder re-reads the
  carry before letting go, so it usually lands the waiter's delta too.
- **One keyed delta per write.** It reads `available` and sends the owed carry as one
  delta: GraphQL `inventoryAdjustQuantities` (Admin API 2026-04) with
  `@idempotent(key: program-<id>-<reason>-<uuid>)` and `changeFromQuantity: null`. Deltas
  commute with store sales, so there is no compare. Each write is booked as pending (its
  amount moved out of the carry) before it is sent, and its outcome is booked after, so a
  crash leaves the exact write to be resent under its key. A variant not yet stocked at
  the location is activated first (`inventoryActivate`). An absolute target (re-arm) is
  turned into the carry `target − available` under the lease and lands the same way.
- **Timeouts settle by key.** A timeout, 5xx, throttle or `IDEMPOTENCY_CONCURRENT_REQUEST`
  resends the SAME request with backoff. So does a 401 or 403 that answers a send that may
  have reached Shopify: an earlier attempt of this request, or a pending write resent from
  an earlier push (`untilSettled`, `checkin-app/src/lib/shopify/stock.ts:189-190`; the
  resent flag is set at `stock.ts:419`). A 401/403 on a first send is a hard error. On the dev store (2026-10-14, shopify-live run
  38673844917) Shopify dedupes `inventoryAdjustQuantities` by key: a resend of a write that
  landed returns its original result instead of applying it again. So a timed-out write
  that landed is booked once, and a hard error, original or replayed, means it did not
  apply. (`inventorySetQuantities` with compare-and-set is not used: its resend is refused
  as stale rather than replayed, which can't tell "landed" from "didn't".) The cap covers
  the lease wait too: about 15 s inside a user request, about 3 minutes for jobs. Webhooks
  (`orders/paid` activation) record the delta and push in the background, staying inside
  Shopify's 5 s webhook timeout.
- **Only a key past its lifetime is unconfirmable.** Shopify keeps a key for 24 h. A write
  still pending after 23 h is not resent, since it could apply twice. It is parked as its
  own entry in `shopifyStockParked`, so parked writes of opposite sign never cancel; the
  board is emailed, and a board member checks Shopify and settles each parked write on
  Revenue Ops > Unconfirmed Shopify stock: "Shopify has it" clears it with no Shopify call;
  "Shopify doesn't have it" moves it back into the carry for the next push. Each settle is
  audited and refused if that write is no longer parked since the page loaded. Setting the
  stock from scratch (re-arm, initial stock) clears parked writes, since Shopify's current
  stock already shows whether each one landed.
- **Never below 0.** A negative delta only takes stock down to 0, so an over-capacity
  program is held at 0 and the shortfall stays owed as a negative carry. Later positive deltas pay it
  down before any seat goes back on sale. The board is alerted when the shortfall grows. A
  refund that Shopify restocks itself triggers a background push (reversals webhook), so
  the shortfall takes that seat straight back off sale.
- **Failure is durable and loud, never thrown.** Whatever doesn't land stays owed,
  `shopifyStockPushNeededAt` is set, the board is emailed (`reportShopifyFailure`), and the
  writer returns false. `changeProgramStock` also says whether the delta was
  *recorded*: once it is in the carry it lands later, so a comp's
  `seatTakenWithoutSaleAt` and a scholarship hold stand whenever it was recorded, and
  only an unrecorded -1 rolls a hold back (PENDING_HOLD_FAILED). The daily
  `reconcile-shopify` job (`healProgramStock`) re-pushes every program left owing; the flag
  clears once nothing is owed.

## 2. Single pool

Each program's capacity lives on **one** stock-tracked Shopify variant, priced at the
base (non-member) rate (`Program.shopifyVariantId`). Inventory on that one variant IS the
program's whole capacity — there is no second, member-priced pool to keep numerically
consistent. A paid program also has a hidden reserved-seat variant
(`Program.claimantShopifyVariantId`) that holds no stock; see "Two store items" below.

Members pay less at the base price via a **server-minted, single-use discount code**
(`mintMemberDiscountCode`, `lib/shopify/discounts.ts`), minted per checkout by
`POST /api/programs/[id]/discount-code` after recomputing the caller's membership status
server-side (never trusting a client flag). A failed mint degrades to an undiscounted link
— checkout is never blocked.

Checkout is an anonymous Shopify cart permalink: nothing in the URL says who is buying, and
its cart attributes are values the customer can edit. So entitlement is judged by the app
at the money event, never trusted from the cart. A minted code names the household it was
minted for (`PRG{programId}-H{householdId}-…`), and `unentitledMemberCodeUse`
(`lib/programs/memberDiscountCode.ts`) checks the order's real enrollees against that
household's fee status. The `orders/paid` webhook and the reconciler's forward pass flag a
failure `DISCOUNT_UNAUTHORIZED` and do not activate the enrollment. Shopify customer
segments would gate the discount at checkout instead, but only for a checkout attached to
a signed-in Shopify customer, which would add a second sign-in for every member.

### A $0 member price

When the member price is exactly $0 (a blank price is not $0) and the full price is above
zero, a claim is `ACTIVE` at once, with no checkout, if the household gets the member price:
the same test the discount code uses, `getsMemberPrice` (`lib/programs/memberPrice.ts`).
Everyone else pays the full price through the store. Every other enrollment check still
applies. A family confirming a reserved place is judged the same way.

No store sale takes the seat, so on a capped program the claim takes it off sale itself
(`-1`) and stamps `seatTakenWithoutSaleAt`, exactly as a comp does; removal returns it
(`+1`). The place records `enrollmentBasis: COMP`, so the match audit reads it as a place
with no payment rather than a missing one.

A hand-made comp records `COMP` too, so the claim also sets `claimedAtZeroPrice`. A lead of
the household may end a place with that mark, by either exit, because nothing was paid; the
mark decides, not the program's price today. Every other active place on a priced program is
the Board's to end, and the program's leader gains nothing. Paying for a place, enrolling it
by hand, approving a request on it and re-enrolling it at a price all clear the mark. The
program page offers "Give up this place" to an adult lead of the household only.

In a program free for everyone, a lead may end any household member's active place that was
never paid for or approved (`NEVER_PAID_FREE_PLACE`), a comp included. A place paid for or
approved before the Board zeroed the price stays the Board's to end.

An unpaid claim made while the place still needed a checkout stays unpaid. The family
finishes it through the store with a discount code for the whole price.

### Two store items

A paid program has a public item (`shopifyVariantId`), whose stock is counted, and a
hidden reserved-seat item (`claimantShopifyVariantId`, an unlisted product), which is not
stock-tracked and never sells out. Every checkout link the app hands out follows a claim,
so it sells the reserved-seat item when the program has one (`checkoutVariantId`,
`lib/programs/variants.ts`); a family holding a claim can pay even when the public item
shows 0. Every filled place ends up exactly
one unit out of the public item's stock, so the store never offers a place a family
already holds. A sale on the public item takes its own unit. A reserved-seat sale takes
none, so activation takes the unit, unless the family's scholarship hold already took it
(`publicStockDelta`, `lib/programs/activateEnrollment.ts`). A program with no capacity
tracks no public stock, so nothing is taken.

Neither item is locked: anyone with its link can buy it without claiming a place. Such an
order seats nobody. The daily check raises it once as an `UNCLAIMED_SEATS` payment problem
naming the program (`raiseUnclaimedSeats`, `lib/finance/reconcile/program.ts`), and the
Board matches it to a family by hand or refunds it. When someone already holds a place on
a paid order, its unfilled seats in other programs are raised the same way. A program made
free no longer stores its store item ids, so an order for its old item is not recognized.

The public item keeps a counted stock for people buying straight from the store. A change
to a program's full price is sent to both store items (`syncProgramPrice`,
`lib/shopify/stock.ts`). A member price is not sent, because members pay the full-price
item through a discount code.

A paid members-only program created with only a member price saves that amount as its
full price too (`fullPriceToSave`, `lib/programCheckout.ts`), so the store has a price to
sell at and no discount code is needed. Sync to Shopify does the same for one that has none.

### Changing a price

The Board or a sysadmin can change a program's prices while nobody holds a place in it.
Any place that isn't withdrawn locks them: unpaid, active, comped, on a payment plan or
reserved (`judgePriceEdit` and `heldPlacesLock`, `lib/programs/priceEdit.ts`). The save
counts places under the Program row lock that a claim also takes, and a claim re-reads the
prices under it, so a claim and a price change can't both succeed. On a members-only
program a new member price moves the full price with it.

Opening a paid members-only program to everyone needs a full price in the same save, and
held places don't stop that. Each held place then keeps the full price it was claimed
under (`ProgramParticipant.claimedFullPriceCents`): an unpaid one's checkout gets a discount
code down to that price even when the household's membership doesn't cover the program.
Places at different prices are paid for in separate checkouts. A code is a fixed amount off,
so one minted before the full price rose leaves the family paying the rise, and one minted
after it, used on a checkout opened at the old price, takes off too much. Either payment
seats them and is flagged to the Board with what they paid and what they owe
(`claimedPriceMismatch`, `lib/programs/activateEnrollment.ts`).

A program that becomes free drops both variants and sets both products to draft. The daily
sale sweep retries a product Shopify didn't confirm. The product ids stay, so pricing the
program again and running Sync to Shopify finds the same products, sends the new price and
leaves the public one hidden until someone re-lists it by hand.

Both products' store descriptions carry a notice that buying the item does not reserve a
place (`lib/shopify/placeNotice.ts`). It names the organization as set on Settings → Email,
or as registered while that is blank. New products are created with it. The daily sale sweep
adds it above the existing text on any paid, unfinished program's product that lacks it, and
replaces the name in it after the setting changes.

### Legacy two-variant shape (removed)

An earlier design gave each program two variants with separate inventory pools kept in
step by a sibling-adjustment on every seat-consuming event. All of that code is gone
and the four legacy columns are dropped:
`shopifyVariantId` is the only stock-tracked variant a program has, and
`adjustProgramInventory` writes exactly that one pool.

## 3. Scholarship lifecycle — the hold ledger

A scholarship / payment-plan request takes a seat out of Shopify's pool the moment it's
requested, not when it's approved. The invariant: **every application-time `-1` is
returned `+1` exactly once**, by whichever of three release paths fires first, or is
**consumed permanently** by approval. `ProgramParticipant.inventoryHeldAt` is the ledger's
state: non-null means a hold is outstanding. `ProgramParticipant.feeHelpRequest` is where
the ask itself stands: `NONE`, `OPEN` (waiting for finance) or `DENIED`.

Two `CHECK` constraints keep the pair meaningful: an ask exists only on a `PENDING` place
(`participant_fee_help_only_pending`), and a hold only on a `PENDING` place with an ask
(`participant_hold_needs_fee_help`). Postgres checks them per statement, so a write that
ends a place's `PENDING` status clears the ask and the hold in the same update.

```
                          ┌──────────────┐
                 apply    │              │  approve
        PENDING ───────►  │  HELD        │ ───────────►  ACTIVE (comped)
     (no hold)   -1       │ (inventoryHeldAt set)        inventoryHeldAt -> null
                          │              │               (hold CONSUMED; +1 on withdrawal)
                          └──────┬───────┘
                                 │ deny (no Shopify op)
                                 ▼
                          ┌──────────────┐
                          │  HELD +      │  a new request is refused (409);
                          │  DENIED      │  the family follows up with finance
                          │ (feeHelpRequest DENIED)
                          └──────┬───────┘
                                 │
              ┌──────────────────┴───────┐
              │ (a) withdraw             │ (b) pay anyway
              ▼                          ▼
     +1, row removed             +1 (compensates the
                                  webhook's real sale),
                                  row -> ACTIVE
```

### Application (`POST /api/programs/[id]/request-payment-plan`)

Stamps `inventoryHeldAt = now()`, guarded so the `-1` only fires the moment
`inventoryHeldAt` transitions **null → set**; a re-POST on a row already holding writes
nothing. A denied request cannot be sent again: the route answers 409 and names the
`financeContactEmail` setting (or the Board, when it is unset) as where to follow up, and
the write itself matches no row whose `feeHelpRequest` is `DENIED`. On a genuine
transition (fresh hold) this emails the Scholarship Review Team and sends the applicant
household an acknowledgement — see §5.

### Denial (`POST /api/finance-ops/payment-plans/refuse`)

Performs **no Shopify operation**. The seat stays held exactly as the application left it
— `feeHelpRequest` becomes `DENIED`, but `inventoryHeldAt` is untouched. The applicant may still pay normally; a board member did not "give away"
their held seat by saying no to a payment plan. (This supersedes an earlier design where
denial fired a `+1` — that let the seat resell out from under a denied-but-not-withdrawn
applicant, silently drifting DB capacity and Shopify's count apart.) Sends no automatic
email — see §5.

A request whose hold failed is denied the same way, and the family can't ask again. It has
no seat to keep, so the place (`PENDING_DENIED`) is otherwise an ordinary unpaid claim: it
gets the non-payment notices and can still be paid.

### Approval (`POST /api/finance-ops/payment-plans`)

No Shopify operation either (the seat was already taken out of the pool at application
time) — approval only stops billing the applicant. It additionally clears
`inventoryHeldAt` to `null` **without** a `+1`: the hold is **consumed**, not released. An
approved participant is a comped enrollment (`ACTIVE`, no order). Removing one later puts
the seat back on sale (`+1`) like any comped place — see "Withdrawing a comped place"
below. Sends no automatic email — see §5.

### Release, exactly once — three paths

A participant leaves by one of two exits in `lib/program/capacity.ts`, and both
release a held seat the same way:

- `deleteAndReleaseHold` removes a place nobody took up: it deletes the row, and if the
  deleted row's `inventoryHeldAt` was set, fires the compensating `+1`. `delete()` is the
  atomicity boundary — a given row can be deleted at most once, so a second delete hits
  Prisma P2025 and is treated as an idempotent no-op by every caller.
- `withdrawParticipant` records someone who took part and left: it keeps the row as
  `WITHDRAWN` with `endedAt` set. It locks the row, reads whether it holds a seat, and
  writes the status, the ask and the cleared hold in one update; the `+1` fires only when
  that update matched a row that held one. The lock keeps a concurrent request from
  taking a hold between the read and the write.

Re-enrolling a withdrawn person reactivates the same row (the key is one row per person
per program) and clears the last stint's order, plan request, denial, approval snapshot
and seat stamp.

The seats an order has spent are its `ProgramOrderSeat` rows, one per person it seated in
the program. Each is written in the transaction that seats the person and stays through
exits and re-enrollment, so an order never seats the same person twice.

**Withdrawing a comped place.** Both exits return the seat (`+1`) when the deleted
row is `ACTIVE` with `seatTakenWithoutSaleAt` set. That stamp records a `-1` actually taken
without a sale: a confirmed admin comp whose decrement succeeded, a $0 member place, or approval of a request
whose hold was held (a request whose hold failed is approved without one). A paid place, a
place enrolled while the program was free, and a comp or approval from before the stamp
existed return nothing; the board restocks those by hand if it wants to.

**Failure semantics (best-effort, not transactional).** The DB write and the Shopify
call cannot share a transaction, so "every −1 comes back +1 exactly once" is guaranteed
against *failed calls* but not against *crashes between the two steps*:

- **Failed `-1` at application time**: the hold stamp is rolled back
  (`request-payment-plan` clears `inventoryHeldAt` again), so no phantom hold is
  recorded; re-submitting retries the decrement. Every failure also emails
  sysadmins/board via `reportShopifyFailure`.
- **Failed `+1` at release time**: the row is already deleted; the caller gets a
  `warning` and the same failure email goes out. Reconciliation is manual (**Sync to
  Shopify** / System Status → Link Status).
- **Crash windows** (process dies between the DB commit and the Shopify call): a
  stranded hold or a missed release can survive. These are visible in the DB
  (`inventoryHeldAt` vs. Shopify's count) and are fixed by the same manual sync; a
  periodic reconcile job is deliberately deferred until the drift is observed in
  practice.

- **(a) Withdrawal** — `DELETE /api/programs/[id]/participants` (self, admin, or
  board removal; the same route handles all three) funnels through this. The caller
  picks `mode: "remove"` or `mode: "withdraw"`; unchosen, a `PENDING` place is removed and
  an `ACTIVE` one withdrawn. It is
  the *only* path a non-payment kick takes: `cron/pending-participants` never
  removes anyone itself (§5.5).
- **(b) Normal payment** — the `orders/paid` webhook's activation path. A denied
  applicant who pays anyway makes Shopify auto-decrement a *second* unit for the same
  seat (the application's hold already took one out); the webhook releases the hold
  (+1) to compensate, guarded transactionally (`inventoryHeldAt` not-null → null) so a
  webhook retry can't release twice. Never allowed to fail the webhook's 200 — Shopify
  retries the whole order on a non-2xx.

## 4. A denied hold has no expiry

No automated job removes a denied applicant. A denied hold stays until the applicant
pays or withdraws, or a board member removes them (release paths (a) and (b)). The
applicant cannot send the request again.

## 5. Notifications

**User decision: an applicant receives exactly one automatic email — the request
acknowledgement.** `src/lib/scholarshipEmails.ts` resolves recipients / fans out; callers
pass a template key and its token values. Sends fire *after* the state transition
commits, fire-and-forget (a failed send never fails the request), and only when the
request actually transitioned (no duplicate mail on a no-op re-POST). Recipient
resolution itself lives in `src/lib/emailRecipients.ts` (`resolveHouseholdRecipients`) — a
household-generic helper, not scholarship-specific — with `scholarshipEmails.ts`
re-exporting it as `resolveScholarshipRecipients` for its existing call sites. The
pending-participants cron (rows below) calls `resolveHouseholdRecipients` directly.

The ACK is three email templates: `scholarship.ackMembership`,
`scholarship.ackProgram` (with a `{{programName}}` token) and
`scholarship.ackProgramHoldFailed`, sent when the Shopify seat hold fails. The Board
edits their wording on Settings → Email Templates, and also on Settings → Email (one
subject for all three, the membership and program bodies); a template with no saved wording sends its
registry default (`email-templates/registry.ts`). The contract above is unchanged:
still the applicant's only automatic email.

**1. Who is emailed when:**

| Event | Route | Review Team | Household |
|---|---|---|---|
| Program request (fresh hold) | `POST /api/programs/[id]/request-payment-plan` | ✅ the finance list (`financeAlertEmailAddress`) | ✅ ack (leads ∪ participant), ungated |
| Membership request | `POST /api/membership/request-payment-plan` | ✅ | ✅ ack (leads only), ungated |
| Membership request, repeat with a different kind | `POST /api/membership/request-payment-plan` | ✅ re-notify showing the corrected kind | — (no second ack) |
| Program approve | `POST /api/finance-ops/payment-plans` | — | **no automatic email** |
| Program deny | `POST /api/finance-ops/payment-plans/refuse` | — | **no automatic email** |
| Membership approve (certify) | `POST /api/finance-ops/membership-payment-plans` | — | **no automatic email** |
| Membership deny | `POST /api/finance-ops/membership-payment-plans/refuse` | — | **no automatic email** |
| Manual-hold | `…/payment-plans/manual-hold` | — | **no email** |
| Non-payment warning (day 1 / 3 / 6) | `GET /api/cron/pending-participants` | — | ✅ warning (non-payer household: leads ∪ participant), ungated |
| Leadership digest (board) | `GET /api/cron/pending-participants` | ✅ the Board list (`boardEmailAddress`) — one digest per run, day-3 + day-7+ tiers | — |

(The cron rows are not scholarship-applicant emails — the sweep excludes requested and
denied rows by design; they are ordinary non-payment notices and do not count against the
one-automatic-email rule.)

**2. Approve/deny are silent by design.** A finance holder decides each request (program
approve/deny, membership approve/deny), never one in the family's own household; a Board
member who is not finance cannot. The Scholarship Review Team communicates these decisions
**manually** — hence no automatic
applicant email. A **denial** sends no automatic notice; the silence is deliberate, not a gap.

A payment or place given outside the store is not a request decision and stays with
the Board: certifying a check or cash payment (`membership-ops/applications/certify-payment`,
and a Board grant) and enrolling someone by hand without a store payment (Board or Finance).
Either one closes an open request on that row. A certify records the payment. A by-hand
enrollment records its basis: a payment made outside the store or a matched order, or
`COMP`, a free place. Neither records a scholarship decision.

**3. No fallback.** The Review Team is the finance list, `BoardSettings.financeAlertEmailAddress`,
set on **Settings → Email**. Unset, nothing is sent and the field shows a red "Not set" pill;
no one is emailed one by one instead.

**4. Membership deny — parity closed, still silent.** The membership side now has both approve and deny (`POST /api/finance-ops/membership-payment-plans/refuse`). Denial clears `isPaymentPlanRequested` back to `false`; the process stays `PENDING_PAYMENT` and the household returns to normal pay-to-activate (membership holds no seat, so denial state is the cleared flag plus the audit row). Like every other request decision it sends **no automatic email** — the Scholarship Review Team communicates the denial manually.

**5. The pending-participants cron never removes anyone — reviewer decision (core customer
service, not a job for a computer).** Each run sends a household the latest of its day-1/3/6
warnings that is due and not yet sent, so a late or skipped run delays a warning instead of
dropping it, and never sends two at once. Warnings go to leads ∪ participant, ungated (previously `[EMAIL DISPATCH]` log stubs while the kick really fired —
now real sends). Day-7+ rows are classified `overdue`, not deleted; removal is a manual
board action via `DELETE /api/programs/[id]/participants` (§3(a)), which routes through
`deleteAndReleaseHold` or `withdrawParticipant` for the hold-ledger release. Any accompanying communication is
manual too (§5.2) — no automatic "you've been removed" email. The cron also sends **one
leadership digest per run** (to the Board list, subject `Non-payment digest: <a>
approaching deadline, <b> overdue`) whenever there's ≥1 row that passed day 3 since the last
completed run ("approaching deadline") or
day-7+ ("overdue") row, listing each by person/program/day-count so the board can decide to
remove or reach out. Nothing sends when both lists are empty.

## 6. Related

- `docs/ops/DEPLOY_MIGRATION_ORDER_OF_OPERATIONS.md` — the expand/contract migration
  convention this design's legacy-variant transition follows.
