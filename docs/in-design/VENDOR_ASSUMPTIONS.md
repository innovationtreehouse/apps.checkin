# Vendor assumptions: a register and weekly live checks

## Problem

apps.checkin hands money, stock and mail to four outside services: the Shopify
store, QuickBooks Online, a Gmail mailbox and, once group sync ships, Google
Workspace Groups. Much of what the app does safely depends on those services
behaving a particular way. When a family pays for a seat, for example, the app
assumes Shopify took the seat out of stock. A test-mode order is assumed to have
taken stock too, so the app gives that seat back; if Shopify did not take it, the
give-back puts a seat on sale that does not exist. QuickBooks is assumed to refuse
an entry dated in a closed period. The receipt mailbox is assumed to be readable
but not writable.

Each assumption was true, or believed true, when someone wrote the code. Nothing
re-checks them. Mocked tests repeat what we believe; they cannot notice that a
vendor changed. Two past audit findings show the gap. One (C79) asked whether
dev-store test orders take real stock, and nobody could say. The other (C4) found
that two planned layers of the Shopify live tests had been dropped from the only
document that tracked them.

## Objective

Every assumption the app makes about these four vendors is written down once,
with the code that relies on it and the check that proves it. A check runs
against test accounts every week and on demand; a check that fails opens a
GitHub issue naming the assumption, and the issue closes itself when the check
passes again. An assumption we cannot check says why, so the gap is visible.

## Executive summary

- **For maintainers:** a new register, `docs/ops/vendor-assumptions.md`, lists
  about 60 assumptions under stable IDs (`SHOP-nn`, `QBO-nn`, `GMAIL-nn`,
  `GWS-nn`). A unit test fails when a live check names an ID the register lacks,
  or a register row claims a check that does not exist.
- **For whoever watches GitHub:** one weekly workflow, `vendor-live.yml`, runs
  every vendor's checks on Monday morning and on demand. A failing assumption
  gets its own issue, labelled `vendor-assumption`. A vendor whose checks could
  not run at all gets a separate "could not run" issue, so a dead runner never
  looks like a green one.
- **What changes for Shopify:** the existing dev-store suite moves from nightly
  to weekly and joins the new workflow. It gains a real test-mode checkout,
  which answers C79 and restores the webhook-payload layer C4 found missing.
- **What deliberately does not change:** no check touches a production account.
  Each vendor has three independent guards, modelled on the Shopify suite's.
  The prod `reconcile-shopify` cron is app work, not a check, and stays as it
  is. There is no dev-dashboard button.
- **What it costs:** nothing measurable. The repository is public, so Actions
  minutes on standard runners are free; a run is about 15 runner-minutes. The
  vendors' test accounts are free, and the four Lambda invokes cost under a cent.

---

## 1. The register

### 1.1 Form

`docs/ops/vendor-assumptions.md` holds one table per vendor. Each row has:

| Column | Meaning |
|---|---|
| ID | `SHOP-nn`, `QBO-nn`, `GMAIL-nn` or `GWS-nn`. Never renumbered; a retired row is deleted and its number never reused. |
| Assumption | What the vendor does, in one sentence a reader can check against the vendor's docs. |
| Relied on by | The file (and function) whose behaviour is wrong if the assumption fails. |
| Check | The live check's file, or one of: `unchecked: <reason>`, `covered: <where>` (something else fails loudly when it breaks), or `manual: <cadence>`. |

A live check's test title starts with its ID in brackets, for example
`it("[SHOP-14] a test-mode checkout takes the seat out of stock", …)`. One test
may carry one ID; one ID may have several tests.

The register is operational reference, so it belongs in `docs/ops/`. It changes
whenever someone adds code that relies on a vendor's behaviour; that PR adds
the row.

### 1.2 The drift test

A jest unit test in the normal CI run reads the register and every live-check
file (`*.shopify-live.ts`, `*.shopify-checkout.ts`, `*.qbo-live.ts`,
`*.gmail-live.ts`, `*.workspace-live.ts`) and fails when:

- a test title carries an ID the register lacks;
- a row's Check column names a file that has no test carrying that ID;
- two rows share an ID.

It reads text only; it imports nothing from the suites, so it needs no
credentials.

### 1.3 Vendors in scope

Shopify, QuickBooks, Gmail and Google Workspace Groups. Other services the app
calls (Resend, Zoho Sign, the OCR model) are out of scope for now, on the
owner's ruling, and get no rows.

---

## 2. The assumptions

Status words: **live** (a check in the weekly run), **new** (a check this plan
adds), **covered**, **unchecked**, **manual**. Code paths are relative to
`checkin-app/src/` unless they start with a workspace name.

### 2.1 Shopify (dev store `treehouse-dev-4folhtgx.myshopify.com`)

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| SHOP-01 | The pinned Admin API version (`2026-01`) is served as itself, with no deprecation header and no fallback to another version. | `lib/shopify/client.ts` `SHOPIFY_API_VERSION` | live: `api-version-canary.shopify-live.ts` |
| SHOP-02 | The inventory API version (`2026-04`) is served as itself. | `lib/shopify/client.ts` `SHOPIFY_INVENTORY_API_VERSION` | new: a second case in the canary |
| SHOP-03 | Resending `inventoryAdjustQuantities` under the same idempotency key returns the first result and does not apply the change twice. | `lib/shopify/stock.ts` | live: `idempotency.shopify-live.ts` |
| SHOP-04 | Shopify keeps an idempotency key for 24 hours. | `lib/shopify/stock.ts` (parks a pending write older than that) | unchecked: proving a lower bound needs a 24-hour wait inside one run; Shopify's docs |
| SHOP-05 | `IDEMPOTENCY_CONCURRENT_REQUEST` is the transient code for a resend that overlaps the first. | `lib/shopify/stock.ts` | unchecked: cannot be provoked reliably |
| SHOP-06 | An inventory write at an inactive or unknown location is rejected. | `lib/shopify/stock.ts` | unchecked: the dev store has one location |
| SHOP-07 | A tracked variant with the `deny` inventory policy refuses to oversell. | `lib/shopify/products.ts` | live: `product-inventory.shopify-live.ts` |
| SHOP-08 | Creating a product with its variant inline avoids Shopify's "Default Title" variant colliding with it. | `lib/shopify/products.ts` `createShopifySingleVariantProgram` | live: `product-inventory.shopify-live.ts` |
| SHOP-09 | A fixed-amount discount with `appliesOnEachItem: true` takes the amount off every unit, not once per cart. | `lib/shopify/discounts.ts` | live: `discount.shopify-live.ts` |
| SHOP-10 | `discountCodeBasicCreate` needs `write_discounts` only, not the REST `write_price_rules` scope. | `lib/shopify/discounts.ts` | live: `discount.shopify-live.ts` |
| SHOP-11 | The client-credentials token lasts 24 hours. | `lib/shopify/client.ts` (caches for 23 h 55 min) | new: assert the grant's `expires_in`, when present, is at least 86,399 s |
| SHOP-12 | The install's granted scopes read back through `currentAppInstallation`, and a `write_X` grant includes `read_X`. | `lib/shopify/accessScopes.ts` | new: run `checkShopifyScopes` against the dev store; expect nothing missing |
| SHOP-13 | `productUpdate` sets status `UNLISTED`, which the REST product resource cannot. | `lib/shopify/products.ts` (reserved-seat product) | new: create a `citest-` product, set UNLISTED, read the status back |
| SHOP-14 | A test-mode checkout takes the bought seat out of stock, as a real order does. (C79) | `app/api/webhooks/shopify/route.ts` → `lib/finance/reconcile/reversals.ts` `returnTestOrderStock` | new: `checkout.shopify-checkout.ts` (§3.2) |
| SHOP-15 | Cart-link attributes arrive on the order as `note_attributes`; the order carries `test: true`, `line_items[].current_quantity`, line `properties` and `discount_codes` in the shapes the handler reads. (C4 layer 2) | `app/api/webhooks/shopify/route.ts`, `…/reversals/route.ts` | new: `checkout.shopify-checkout.ts` reads the order back at the pinned version |
| SHOP-16 | A refund with restock puts the seat back in stock without the app's help. | `app/api/webhooks/shopify/reversals/route.ts` | new: refund the checkout's order with restock; expect `available` back up |
| SHOP-17 | `orders/paid` and the four reversal topics reach ops-dev, signed with the store's webhook secret. (C4 layer 2, delivery) | `lib/webhookAuth.ts`, webhook routes | unchecked: the dev store's subscriptions were made in the store admin, which the Admin API cannot list; ops-dev's delivery log (Settings → Shopify Webhook) shows each delivery |
| SHOP-18 | Shopify waits 5 seconds for a webhook reply and stops retrying within 48 hours. | `lib/shopifyWebhookReceipt.ts`, `lib/shopify/stock.ts` (deferred push) | unchecked: Shopify's docs |
| SHOP-19 | "Send test notification" uses the fixed sample order id `820982911946154508`. | `lib/shopifyWebhookReceipt.ts` `isShopifyTestNotification` | unchecked: Shopify's docs; a changed id makes a sample delivery look real, which the handler then refuses for lack of cart attributes |
| SHOP-20 | Orders older than the app's read window come back as null, not as an error. | `lib/finance/reconcile/liveOrder.ts` | unchecked: needs an order older than 60 days on the dev store |
| SHOP-21 | The app's stored variant and product ids match the store's. (C4 layer 3) | `MembershipYearVariant`, `Program.shopifyVariantId` | covered: the in-app scope health check, the checkout's variant-match guard, and the dev reset's by-name link, which fails naming the missing product |
| SHOP-22 | One bulk operation runs at a time; a second start answers a `userError`. | `s-read-function/src/shopify/bulk.ts` | unchecked: s-read fails loudly on it |
| SHOP-23 | The payouts summary field is `refundsFeeGross`, and an unknown field rejects the whole query. | `s-read-function/src/shopify/queries.ts` | covered: s-read's own sync fails on the first run after a rename |
| SHOP-24 | GraphQL throttling follows the published cost-bucket formula. | `s-read-function/src/shopify/client.ts` | unchecked: Shopify's docs |

### 2.2 QuickBooks Online (the dev sandbox company)

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| QBO-01 | Requests at `minorversion=70` are served at 70. | `packages/quickbooks/src/client.ts` `MINOR_VERSION` | new: canary (below) |
| QBO-02 | Development keys cannot open a production company. | `packages/quickbooks/src/guard.ts` `assertQboClientId` | unchecked: Intuit's docs; the guard's other two layers stand without it |
| QBO-03 | A create replayed with the same `requestid` inside the dedup window returns the first entity. | `packages/quickbooks/src/write.ts` | new: create, replay, compare `Id` |
| QBO-04 | A 50-character `requestid` is accepted. | `packages/quickbooks/src/client.ts` `qbKey` | new: create with a key of exactly 50 characters |
| QBO-05 | `PrivateNote` keeps the `[checkin:<key>]` marker verbatim. | `packages/quickbooks/src/match.ts` `appKeyOf` | new: read each created entry back |
| QBO-06 | `Preferences` reads as one row; `BookCloseDate` is absent with the books open and a date once closed. | `packages/quickbooks/src/client.ts` `bookCloseDate` | live: `sandbox-checks` (§3.3) |
| QBO-07 | A create dated in a closed period, closed with "Required password", fails with fault 6210. | `packages/quickbooks/src/write.ts` `CLOSED_PERIOD_FAULT` | live: `sandbox-checks` |
| QBO-08 | `MetaData.CreateTime` can be filtered and ordered on `Deposit`, `Purchase`, `Bill` and `JournalEntry`, oldest first. | `packages/quickbooks/src/client.ts` `createdSince` | live: `sandbox-checks` |
| QBO-09 | A query returns 100 rows unless `MAXRESULTS` says otherwise, and at most 1,000. | `packages/quickbooks/src/client.ts` `PAGE_SIZE`, id lookup | live: `sandbox-checks` (the 100 default); the 1,000 ceiling is unchecked |
| QBO-10 | The writer's bodies are accepted for each writable entity: non-Check `Purchase`, `Bill`, `Deposit`, `Vendor`, and a balanced in-kind `JournalEntry`. | `packages/quickbooks/src/write.ts`, `findOrCreateInKindJournal` | new: one create of each per run |
| QBO-11 | A vendor name a Customer already holds is refused, so `createVendor` adds " (Vendor)". | `packages/quickbooks/src/client.ts` `createVendor` | new: create a vendor named after a sandbox sample customer |
| QBO-12 | `FullyQualifiedName` finds a nested class or account as `Parent:Child`. | `classNamed`, `accountNamed` | new: look up a nested sample-company class |
| QBO-13 | Intuit allows 500 requests a minute and 10 in flight per company, and answers over-limit with 429 and `Retry-After`. | `packages/quickbooks/src/pacer.ts` | unchecked: Intuit's docs (owner ruled against provoking a 429) |
| QBO-14 | The Builder tier allows 500,000 metered calls a month. | `packages/quickbooks/src/pacer.ts` (daily count log) | manual: quarterly, from Intuit's developer dashboard |
| QBO-15 | Access tokens last about an hour; refresh tokens rotate and last about 100 days, and a weekly keepalive keeps an idle grant alive. | `qbo-refresher-function` | covered: the refresher's `invalid_grant` alarm, and every run's token fetch (a failure opens "could not run") |
| QBO-16 | The sandbox company stays alive and keeps its sample data. | the checks themselves | covered: "could not run" |
| QBO-17 | QuickBooks may shift an entry's date by a day or two. | `packages/quickbooks/src/match.ts` (date grace) | unchecked: no way to provoke it |

**The QBO-01 canary.** Shopify's canary reads a deprecation header; QuickBooks
has no published equivalent. The check sends one read at `minorversion=70` and
one at a version below Intuit's floor, and compares: if both answer the same
shape and neither carries a warning, the canary records that QuickBooks no longer
distinguishes versions, which means 70 is not what we get. The exact signal is
chosen when the check is built; if QuickBooks gives none, QBO-01 becomes a
quarterly manual check of Intuit's minor-version page. I believe, but have not
verified, that Intuit stopped serving minor versions below 75 in 2025.

### 2.3 Gmail (the dev receipt mailbox)

The grant is `gmail.readonly`. Developer discussion D2 asks whether intake
should mark mail processed, which needs `gmail.modify`; this design does not
wait for it. If D2 moves to modify, label assumptions get rows then.

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| GMAIL-01 | The refresher's token names its mailbox and carries exactly `gmail.readonly`. | `gmail-refresher-function`, `lib/receipt/gmailToken.ts` | new: Google's tokeninfo endpoint |
| GMAIL-02 | With that token, changing a label is refused. | `docs/architecture/RECEIPT.md` "never labels, moves or deletes" | new: a `modify` call on the newest message expects 403 (no sample: list call instead) |
| GMAIL-03 | A request naming another mailbox as the Gmail user is refused. | `packages/receipt/src/lib/gmail.ts` `createGmailReader` | new: `users/<other>/profile` expects 4xx |
| GMAIL-04 | `users.getProfile` returns `historyId` as a decimal string of an unsigned 64-bit number. | `services/mailIntake.ts` checkpoint (BigInt compare) | new |
| GMAIL-05 | `history.list` from an unusable start id answers 404, or 400 naming `startHistoryId`. | `packages/receipt/src/lib/gmail.ts` | new: start from id 1 |
| GMAIL-06 | `history.list` pages hold up to 500 records, oldest first. | `services/mailIntake.ts` | new: one page read succeeds; order checked when it holds two or more records |
| GMAIL-07 | `messages.list` accepts `newer_than:30d -in:sent -in:drafts` and lists newest first. | `packages/receipt/src/lib/gmail.ts` `listRecent` | new |
| GMAIL-08 | The system labels `SENT`, `DRAFT`, `SPAM` and `TRASH` exist under those ids. | `packages/receipt/src/lib/gmail.ts` | new: `labels.list` |
| GMAIL-09 | `format=raw` returns the whole RFC 822 message, base64url. | `services/mailIntake.ts` capture | new: on the newest inbound message |
| GMAIL-10 | The topmost `Authentication-Results` header on inbound mail is Google's (`mx.google.com`), with one dmarc result and parseable dkim results. | `packages/receipt/src/services/mailIntake.ts` `dmarcAligned` | new: on the newest inbound message |
| GMAIL-11 | Gmail keeps about a week of history. | `services/mailIntake.ts` (sweep fallback) | unchecked: Google's docs |

**No sample.** GMAIL-02, 09 and 10 need a real inbound message. The dev mailbox
deletes mail after seven days, so a quiet week leaves nothing to read. Then the
check reports "no sample" rather than pass or fail; three runs in a row with no
sample open an issue for that ID, since three weeks with no mail most likely
means delivery to the dev mailbox broke.

### 2.4 Google Workspace Groups (gated on the group-sync PRs)

These come from `docs/in-design/MEMBERSHIP_SYNC.md` and will be checked against
the code once it merges; until then they are rows without checks, and the drift
test lets a `GWS-nn` row name a check file that does not exist yet only while
the row says `pending: group-sync`.

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| GWS-01 | The consent token carries only group-membership and read-only audit-report scopes. | the Google consent tool and refresher | new: tokeninfo |
| GWS-02 | A Groups-limited admin can list, insert and delete members of a group in the domain. | `@checkin/google-workspace` | new: on `citest-sync-1` |
| GWS-03 | Inserting a member twice answers 409, and deleting an absent one answers 404. | `lib/sync/` apply step | new |
| GWS-04 | The Reports API (`activities.list`, groups application) records each change with its actor and time, within minutes. | MEMBERSHIP_SYNC §3.2 ordering, §10.4 attribution | new: find the run's own insert and delete; record the delay |
| GWS-05 | The Groups API cannot tell a self-removal from an admin removal. | MEMBERSHIP_SYNC §3.3 | covered by GWS-04's actor field, once observed |
| GWS-06 | Directory write quotas are as Google documents them. | MEMBERSHIP_SYNC §7.3 | unchecked: Google's docs |
| GWS-07 | Google removes a bouncing address from a group on its own. | MEMBERSHIP_SYNC §3.3 bounce-eject | unchecked: needs a real bounce |

---

## 3. The check runner

### 3.1 One workflow

`.github/workflows/shopify-live.yml` becomes `vendor-live.yml`:

```yaml
on:
  schedule:
    - cron: "17 8 * * 1"   # Mondays, off-peak for the org
  workflow_dispatch:
concurrency:
  group: vendor-live
  cancel-in-progress: false
```

| Job | Gate | Runs |
|---|---|---|
| `shopify` | `vars.SHOPIFY_LIVE_ENABLED` | janitor (pre), `npm run test:shopify-live`, then the Playwright checkout, janitor (post, `always()`) |
| `quickbooks` | `vars.QBO_LIVE_ENABLED` | `vitest` on `packages/quickbooks` with a live config matching `*.qbo-live.ts` |
| `gmail` | `vars.GMAIL_LIVE_ENABLED` | `vitest` on `packages/receipt` with a live config matching `*.gmail-live.ts` |
| `workspace` | `vars.GWS_LIVE_ENABLED` | `vitest` on `packages/google-workspace` with a live config matching `*.workspace-live.ts` |
| `report` | `always()` | files and closes issues (§4) |

Each runner writes a JSON report (jest `--json`, vitest's JSON reporter,
Playwright's JSON reporter), uploaded as an artifact the `report` job reads. A
vendor whose enable variable is not `true` is skipped, and `report` leaves its
issues alone.

The live suffixes keep these files invisible to every other run, as
`*.shopify-live.ts` does today: jest only matches `*.test.ts`, vitest only
`*.test.ts` and `*.spec.ts`, and the browser e2e config only `*.e2e.ts`.

`sandbox-checks.ts` stops being a by-hand two-pass script: its assertions move
into `sandbox.qbo-live.ts`, which runs the open path (dated today) and the closed
path (dated on the fixed closing date, §3.3) every week. The script is deleted.

### 3.2 The Shopify checkout (SHOP-14, 15, 16)

A Playwright spec, `checkin-app/shopify-live/checkout.shopify-checkout.ts`, with
its own small config:

1. Create a `citest-` product with one tracked variant, stock 3, `deny` policy,
   and read `available`.
2. Open the dev store's storefront (it is password-protected; the password is a
   secret), follow a cart link built the way the app builds one, with
   `Program_ID` and `CheckMeIn_Account_ID` attributes in the reserved
   `citest` id range, and pay with Shopify's Bogus gateway.
3. Find the order through the Admin API by the product id, at the pinned API
   version, and assert SHOP-15's fields.
4. Read `available` again. SHOP-14 passes when it dropped by one.
5. Refund the order with restock and read `available` once more (SHOP-16).
6. Cancel and delete the order; the janitor deletes the product.

The spec never solves a bot challenge. If Shopify shows one, the spec stops and
the job reports "could not run". If the checkout is flaky over its first four
weekly runs, it is retired: one person runs the same checkout once by hand, the
result goes in the register as `manual: <date>, redo yearly`, and SHOP-15 and 16
become unchecked.

Steps 3, 5 and 6 need `write_orders` (read covers step 3; refund and delete need
write). The dev store's app gains that scope; the production app does not.

### 3.3 Guards: three per vendor

Each vendor's checks refuse to start unless all three of its guards pass. Every
guard is a pure function covered by the normal unit run, as `shopify-live/guard.ts`
is today, so what keeps the checks off production is itself tested in CI.

| Vendor | 1. Never production | 2. Two keys | 3. Shape |
|---|---|---|---|
| Shopify | the production domain, a code constant, is refused | `SHOPIFY_STORE_DOMAIN` (pinned in the workflow) equals the `SHOPIFY_LIVE_ALLOWED_DOMAIN` variable | `*.myshopify.com` (unchanged `guard.ts`) |
| QuickBooks | `assertQboTarget` with `CHECKIN_ENV=dev`: only the sandbox API host | the realm the refresher answers equals the `QBO_SANDBOX_REALM_ALLOWED` variable | `assertQboClientId`: the token is from development keys; `assertPayloadMarked` on every write |
| Gmail | the mailbox is not the `RECEIPT_PROD_MAILBOX_ADDRESS` variable | the mailbox the refresher answers equals the `GMAIL_LIVE_ALLOWED_MAILBOX` variable, which equals the one the workflow pins | tokeninfo shows exactly `gmail.readonly`, so even a wrong mailbox cannot be changed |
| Workspace | the group is neither the members-list nor the newsletter address (variables) | the group equals one in the `GWS_LIVE_ALLOWED_GROUPS` variable | the group's local part starts with `citest-` |

Collapsing any vendor's guards into one setting is the change to refuse, for
the reason the Shopify doc gives: one mistaken value would point a check at a
live account.

**QuickBooks sandbox state.** A person closes the sandbox books once, at a
fixed date well before any test data (2020-12-31), with "Required password".
After that every run checks both QBO-07 and the open path. The checks' entries
are keyed under their own lane (`vendorcheck:<run>-<case>`), so the dev app's
matcher never takes them for its own. They are left in the sandbox, about ten
a week; the client is create-only by design, and adding a delete path only for
tests would widen it.

### 3.4 Credentials

QuickBooks refresh tokens rotate, and each dev refresher Lambda is the only
holder of its vendor's refresh token. The checks therefore never hold one: a
GitHub OIDC role, `checkin-ci-vendor-live-dev`, may only call
`lambda:InvokeFunction` on the dev QuickBooks and dev Gmail refreshers (and the
dev Workspace refresher once it exists), and the jobs ask each for
`{"action": "current"}`. The role trusts only jobs in a GitHub environment,
`vendor-live`, restricted to `main`, so a branch cannot assume it.

| What | Kind | Who sets it |
|---|---|---|
| `SHOPIFY_LIVE_CLIENT_ID`, `SHOPIFY_LIVE_CLIENT_SECRET` | secret | exist |
| `SHOPIFY_LIVE_ALLOWED_DOMAIN`, `SHOPIFY_LIVE_ENABLED` | variable | exist |
| `SHOPIFY_LIVE_STOREFRONT_PASSWORD` | secret | repo admin |
| `write_orders` on the dev store app; Bogus gateway on | store setting | dev-store admin |
| `checkin-ci-vendor-live-dev` role | infra | infra repo PR (this plan), applied by the infra operator |
| `vendor-live` environment, limited to `main` | repo setting | repo admin |
| `QBO_LIVE_ENABLED`, `QBO_SANDBOX_REALM_ALLOWED`, `QBO_DEV_CLIENT_ID`, `QBO_LIVE_REFRESHER_FN` | variable | repo admin, values from the dev task definition |
| Sandbox books closed at 2020-12-31 | QuickBooks setting | Finance or the owner, once |
| `GMAIL_LIVE_ENABLED`, `GMAIL_LIVE_ALLOWED_MAILBOX`, `RECEIPT_PROD_MAILBOX_ADDRESS`, `GMAIL_LIVE_REFRESHER_FN` | variable | repo admin |
| `GWS_LIVE_ENABLED`, `GWS_LIVE_ALLOWED_GROUPS`, the two list addresses, `GWS_LIVE_REFRESHER_FN` | variable | repo admin, after group sync merges |
| `citest-sync-1`, `citest-sync-2` groups | Workspace | a Workspace admin, once |

Mailbox and group addresses are variables, never code constants, so no real
address is committed.

### 3.5 Cost per run

| Item | Per run |
|---|---|
| Actions minutes | about 15 on `ubuntu-latest`; free, since the repository is public |
| Shopify | one checkout on the Bogus gateway; dev stores are free |
| QuickBooks | about 100 sandbox calls. I believe sandbox calls are not metered against the Builder tier, but have not verified it; even if they are, 400 a month is under 0.1% of 500,000 |
| Gmail, Workspace | a few dozen calls, inside the free quotas |
| Lambda | three or four invokes, well under a cent |

---

## 4. Failure path

The `report` job is a short Node script, `.github/scripts/vendor-issues.mjs`,
using `gh` the way the nightly browser-test job does.

- **Per assumption.** For each ID with a failing test, the script finds the open
  issue titled `Vendor assumption failing: <ID>` (label `vendor-assumption`) and
  comments on it, or creates it. For each ID whose tests all pass, it comments
  that the check passes again and closes the issue.
- **Could not run.** A vendor job that failed before its runner wrote a report
  (a guard refused, the token fetch failed, the checkout hit a bot challenge)
  opens or updates `Vendor checks could not run: <vendor>`, closed by that
  vendor's next run that reports. A vendor that could not run touches none of
  its per-assumption issues, so a dead runner neither opens nor closes them.
- **No sample.** The script reads the previous two runs' reports (artifacts are
  kept 90 days); an ID with "no sample" in all three opens its issue with that
  reason.
- **Public text only.** The repository is public, so an issue body carries the
  ID, the assumption's one sentence, the test title, the run link and the commit.
  Never a vendor's response body: a QuickBooks fault or a Gmail message could
  carry names.

Only scheduled runs file issues; a `workflow_dispatch` run reports in its own
log, so checking a branch by hand never closes an issue main still fails. This
matches the nightly browser tests.

The checks gate no deploy.

---

## 5. PR plan

No PR is stacked on another; each is based on `main`. None touches the security
boundary: the checks call vendors from CI through clients and outbound surfaces
that already exist. If building a check shows it needs a new outbound surface,
that surface ships first in its own registry PR.

| # | Repo | What | Waits for |
|---|---|---|---|
| 1 | apps.checkin | The register (`docs/ops/vendor-assumptions.md`), the drift test, IDs on the existing Shopify tests, `shopify-live.yml` renamed `vendor-live.yml` on the weekly cron with the `report` job; `docs/ops/shopify-live-tests.md` updated | this design merging |
| 2 | infra | The `checkin-ci-vendor-live-dev` OIDC role | nothing; may merge alongside 1 |
| 3 | apps.checkin | New Shopify checks (SHOP-02, 11, 12, 13) and the checkout spec (SHOP-14, 15, 16) | 1 merged; dev-store scope, Bogus gateway and password set |
| 4 | apps.checkin | `sandbox.qbo-live.ts` (replacing `sandbox-checks.ts`) plus QBO-01, 03, 04, 05, 10, 11, 12; the `quickbooks` job | 1 merged; role applied; sandbox books closed |
| 5 | apps.checkin | The Gmail checks and the `gmail` job | 1 merged; role applied |
| 6 | apps.checkin | The Workspace checks and the `workspace` job; the `pending` exception leaves the drift test | the group-sync PRs merged; test groups made |

PR 1 also deletes this working doc; its permanent text has moved into the
register, and §3 and §4 become the register's "How the checks run" section.
Each later PR adds its own ops steps to that section.

Not in this plan: a production CloudWatch alarm on QuickBooks' monthly call
count (QBO-14). It is infra work and a separate follow-up.

---

## Appendix: provenance

- C79 is audit finding PR2328-F01: whether dev-store test orders take stock.
- C4 is audit finding PR1566-F01: PR #1566 distilled the Shopify live-test design
  into `docs/ops/` and dropped its deferred layers 2 (webhook smoke) and 3
  (config drift). §3.2 restores layer 2's payload half; layer 3 is SHOP-21.
- The Shopify live suite itself came from #967; #3966, #4022 and #4038 built its
  idempotency and inventory cases.
- Owner answers VC-1 to VC-14, relayed 2026-12-07, decided the register's form,
  the vendor list, the single weekly workflow, per-assumption issues, the
  checkout, the credential path, the Gmail sample rule, not waiting for D2, not
  provoking a 429, the manual tier check, leaving sandbox entries, closing the
  sandbox books once, and the Workspace test groups.

**Alternatives considered.** A machine-readable register with a generated view
(rejected: a markdown table plus a text-only drift test gives the same guarantee
with one file). One issue per run (rejected: a run failing two unrelated
assumptions would hide the second behind the first). Separate consents with
tokens held as GitHub secrets (rejected: QuickBooks' rotating refresh token would
need CI to write a secret back each run). A separate paid Workspace tenant
(rejected: a monthly seat and a second domain, for checks that dedicated test
groups cover).
