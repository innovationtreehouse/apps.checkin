# Vendor assumptions

The app hands money, stock and mail to four outside services: the Shopify store,
QuickBooks Online, a Gmail mailbox and, once group sync ships, Google Workspace
Groups. Much of what it does safely depends on those services behaving a
particular way. This register lists each such assumption once, under a stable
ID, with the code that breaks if the assumption fails and the check that proves
it. Mocked tests repeat what we believe a vendor does; only a check against the
vendor's test account notices when the vendor changes.

Other services the app calls (Resend, Zoho Sign, the OCR model) are out of scope
and get no rows.

## How to read and edit the register

Each vendor has one table. Each row has:

| Column | Meaning |
|---|---|
| ID | `SHOP-nn`, `QBO-nn`, `GMAIL-nn` or `GWS-nn`. Never renumbered; a retired row is deleted and its number never reused. |
| Assumption | What the vendor does, in one sentence a reader can check against the vendor's docs. |
| Relied on by | The file (and function) whose behaviour is wrong if the assumption fails. |
| Check | The live check's file name, or one of `unchecked: <reason>`, `covered: <where>` (something else fails loudly when it breaks) or `manual: <cadence>`. A `GWS-nn` row may say `pending: group-sync` until the group-sync code merges. |

A Check that names files gives their bare file names, not paths. A literal `|` inside a cell is written `\|`.

A live check's test title starts with its ID in brackets, for example
`it("[SHOP-03] adjust: … applies once", …)`. A test carries one ID; one ID may
have several tests. A row whose check is planned but not built says
`unchecked: planned, <what>` until the PR that builds it names the file.

Code paths are relative to `checkin-app/src/` unless they start with a workspace
or package name. A PR that adds code relying on a vendor's behaviour adds the
row.

**The drift test.** `checkin-app/src/lib/__tests__/vendorAssumptionsDrift.test.ts`
runs in the normal unit run. It reads this file and every live-check file
(`*.shopify-live.ts`, `*.shopify-checkout.ts`, `*.qbo-live.ts`, `*.gmail-live.ts`,
`*.workspace-live.ts`) as text, and fails when a test title does not start with
an ID this register holds, when a row's Check names a file with no test carrying
that ID, when two rows share an ID, or when a Check follows none of the forms
above. It imports nothing from the suites, so it needs no credentials.

## Shopify (the dev store)

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| SHOP-01 | The pinned Admin API version (`2026-01`) is served as itself, with no deprecation header and no fallback to another version. | `lib/shopify/client.ts` `SHOPIFY_API_VERSION` | `api-version-canary.shopify-live.ts` |
| SHOP-02 | The inventory API version (`2026-04`) is served as itself. | `lib/shopify/client.ts` `SHOPIFY_INVENTORY_API_VERSION` | unchecked: planned, a second case in the canary |
| SHOP-03 | Resending `inventoryActivate` or `inventoryAdjustQuantities` under the same idempotency key returns the first result and does not apply the change twice. | `lib/shopify/stock.ts` | `idempotency.shopify-live.ts` |
| SHOP-04 | Shopify keeps an idempotency key for 24 hours. | `lib/shopify/stock.ts` (parks a pending write older than that) | unchecked: proving a lower bound needs a 24-hour wait inside one run; Shopify's docs |
| SHOP-05 | `IDEMPOTENCY_CONCURRENT_REQUEST` is the transient code for a resend that overlaps the first. | `lib/shopify/stock.ts` | unchecked: cannot be provoked reliably |
| SHOP-06 | An inventory write at an inactive or unknown location is rejected. | `lib/shopify/stock.ts` | unchecked: the dev store has one location |
| SHOP-07 | A tracked variant with the `deny` inventory policy refuses to oversell. | `lib/shopify/products.ts` | unchecked: the suite reads back that the variant is stored with `deny`, but only a checkout past the stock can show the refusal, and the SHOP-14 checkout buys within it |
| SHOP-08 | Creating a product with its variant inline avoids Shopify's "Default Title" variant colliding with it. | `lib/shopify/products.ts` `createShopifySingleVariantProgram` | `product-inventory.shopify-live.ts` |
| SHOP-09 | A fixed-amount discount with `appliesOnEachItem: true` takes the amount off every unit, not once per cart. | `lib/shopify/discounts.ts` | `discount.shopify-live.ts` |
| SHOP-10 | `discountCodeBasicCreate` needs `write_discounts` only, not the REST `write_price_rules` scope. | `lib/shopify/discounts.ts` | covered: the SHOP-09 mint in `discount.shopify-live.ts` runs with only `write_discounts` granted and fails without it |
| SHOP-11 | The client-credentials token lasts 24 hours. | `lib/shopify/client.ts` (caches for 23 h 55 min) | unchecked: planned, assert the grant's `expires_in`, when present, is at least 86,100 s |
| SHOP-12 | The install's granted scopes read back through `currentAppInstallation`, and a `write_X` grant includes `read_X`. | `lib/shopify/accessScopes.ts` | unchecked: planned, run `checkShopifyScopes` against the dev store and expect nothing missing |
| SHOP-13 | `productUpdate` sets status `UNLISTED`, which the REST product resource cannot. | `lib/shopify/products.ts` (reserved-seat product) | unchecked: planned, set a `citest-` product UNLISTED and read the status back |
| SHOP-14 | A test-mode checkout takes the bought seat out of stock, as a real order does. | `app/api/webhooks/shopify/route.ts` → `lib/finance/reconcile/reversals.ts` `returnTestOrderStock` | `checkout.shopify-checkout.ts` |
| SHOP-15 | Cart-link attributes arrive on the order as `note_attributes`; the order carries `test: true`, `line_items[].current_quantity`, line `properties` and `discount_codes` in the shapes the handler reads. | `app/api/webhooks/shopify/route.ts`, `…/reversals/route.ts` | `checkout.shopify-checkout.ts` |
| SHOP-16 | A refund with restock puts the seat back in stock without the app's help. | `app/api/webhooks/shopify/reversals/route.ts` | `checkout.shopify-checkout.ts` |
| SHOP-17 | `orders/paid` and the four reversal topics reach ops-dev, signed with the store's webhook secret. | `lib/webhookAuth.ts`, webhook routes | unchecked: the dev store's subscriptions were made in the store admin, which the Admin API cannot list; ops-dev's delivery log (Settings → Shopify Webhook) shows each delivery |
| SHOP-18 | Shopify waits 5 seconds for a webhook reply and stops retrying within 48 hours. | `lib/shopifyWebhookReceipt.ts`, `lib/shopify/stock.ts` (deferred push) | unchecked: Shopify's docs |
| SHOP-19 | "Send test notification" uses the fixed sample order id `820982911946154508`. | `lib/shopifyWebhookReceipt.ts` `isShopifyTestNotification` | unchecked: Shopify's docs; a changed id makes a sample delivery look real, which the handler then refuses for lack of cart attributes |
| SHOP-20 | Orders older than the app's read window come back as null, not as an error. | `lib/finance/reconcile/liveOrder.ts` | unchecked: needs an order older than 60 days on the dev store |
| SHOP-21 | The app's stored variant and product ids match the store's. | `MembershipYearVariant`, `Program.shopifyVariantId` | covered: the in-app scope health check, the checkout's variant-match guard, and the dev reset's by-name link, which fails naming the missing product |
| SHOP-22 | One bulk operation runs at a time; a second start answers a `userError`. | `s-read-function/src/shopify/bulk.ts` | unchecked: s-read fails loudly on it |
| SHOP-23 | The payouts summary field is `refundsFeeGross`, and an unknown field rejects the whole query. | `s-read-function/src/shopify/queries.ts` | covered: s-read's own sync fails on the first run after a rename |
| SHOP-24 | GraphQL throttling follows the published cost-bucket formula. | `s-read-function/src/shopify/client.ts` | unchecked: Shopify's docs |
| SHOP-25 | `inventoryAdjustQuantities` applies a signed delta to a variant's `available` count at the location, once the item is activated there. | `lib/shopify/stock.ts`, `adjustProgramInventory` | `product-inventory.shopify-live.ts` |
| SHOP-26 | `productUpdate` sent only `descriptionHtml` changes the description and leaves status, price and stock alone, and `descriptionHtml` reads back with the text as sent. | `lib/shopify/products.ts` `ensurePlaceNotice` | unchecked: Shopify's docs |

Two tests in the Shopify suite guard app-side behaviour under their file's ID:
the zero-amount mint (SHOP-09) and the free-program create (SHOP-08) make no
Shopify call.

## QuickBooks Online (the dev sandbox company)

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| QBO-01 | Requests at `minorversion=75` are served at 75. | `packages/quickbooks/src/client.ts` `MINOR_VERSION` | manual: quarterly, Intuit's minor-version page |
| QBO-02 | Development keys cannot open a production company. | `packages/quickbooks/src/guard.ts` `assertQboClientId` | unchecked: Intuit's docs; the guard's other two layers stand without it |
| QBO-03 | A create replayed with the same `requestid` inside the dedup window returns the first entity. | `packages/quickbooks/src/write.ts` | `writes.qbo-live.ts` |
| QBO-04 | A `requestid` of up to 50 characters as sent (URL-encoded, so `:` and `/` count 3 each) is accepted, with 0, 1 or 2 colons. Hypothesis, from one run: QBO limits the encoded value; 48 raw with one `:` (50 sent) was accepted and 48 raw with two `:` (52 sent) refused with fault 6000. The probe walks each colon count down from 50 sent and reports the longest accepted, raw and sent; it cannot send past the cap, so a higher limit reads as 50. | `packages/quickbooks/src/client.ts` `qbKey`, `MAX_KEY_SENT` | `writes.qbo-live.ts` |
| QBO-05 | `PrivateNote` keeps the `[checkin:<key>]` marker verbatim. | `packages/quickbooks/src/client.ts` `appKeyOf` | `writes.qbo-live.ts` |
| QBO-06 | `Preferences` reads as one row, and `BookCloseDate` reads as the closing date once the books are closed. | `packages/quickbooks/src/client.ts` `bookCloseDate` | `sandbox.qbo-live.ts` |
| QBO-07 | A create dated in a closed period, closed with "Required password", fails with fault 6210. | `packages/quickbooks/src/write.ts` `CLOSED_PERIOD_FAULT` | `sandbox.qbo-live.ts` |
| QBO-08 | `MetaData.CreateTime` can be filtered and ordered on `Deposit`, `Purchase`, `Bill` and `JournalEntry`, oldest first. | `packages/quickbooks/src/client.ts` `createdSince` | `sandbox.qbo-live.ts` |
| QBO-09 | A query returns 100 rows unless `MAXRESULTS` says otherwise, and at most 1,000. | `packages/quickbooks/src/client.ts` `PAGE_SIZE`, id lookup | `sandbox.qbo-live.ts` |
| QBO-10 | The writer's bodies are accepted for each writable entity: non-Check `Purchase`, `Bill`, `Deposit`, `Vendor`, and a balanced in-kind `JournalEntry`. | `packages/quickbooks/src/write.ts`, `findOrCreateInKindJournal` | `writes.qbo-live.ts` |
| QBO-11 | A vendor name a Customer already holds is refused, so `createVendor` adds " (Vendor)". | `packages/quickbooks/src/write.ts` `createVendor` | `writes.qbo-live.ts` |
| QBO-12 | `FullyQualifiedName` finds a nested class or account as `Parent:Child`. | `packages/quickbooks/src/client.ts` `classNamed`, `accountNamed` | `sandbox.qbo-live.ts` |
| QBO-13 | Intuit allows 500 requests a minute and 10 a second per company, and answers over-limit with 429 and `Retry-After`. | `packages/quickbooks/src/pacer.ts` | unchecked: Intuit's docs; the owner ruled against provoking a 429 |
| QBO-14 | The Builder tier allows 500,000 metered calls a month. | `packages/quickbooks/src/pacer.ts` (daily count log) | manual: quarterly, from Intuit's developer dashboard |
| QBO-15 | Access tokens last about an hour; refresh tokens rotate and last about 100 days, and a weekly keepalive keeps an idle grant alive. | `qbo-refresher-function` | covered: the refresher's `invalid_grant` alarm, and every run's token fetch (a failure opens "could not run") |
| QBO-16 | The sandbox company stays alive and keeps its sample data. | the checks themselves | covered: "could not run" |
| QBO-17 | QuickBooks may shift an entry's date by a day or two. | `packages/quickbooks/src/match.ts` (date grace) | unchecked: no way to provoke it |
| QBO-18 | With the books never closed, `BookCloseDate` is absent. | `packages/quickbooks/src/client.ts` `bookCloseDate` | unchecked: the sandbox books are closed, and a closed sandbox never reads `BookCloseDate` as absent again |
| QBO-19 | The sandbox keeps the records the checks set up until Intuit resets it, and a reset removes the Customer `TEST-Vendorcheck Customer` with them. | the checks themselves | `reset.qbo-live.ts` |
| QBO-20 | An `Account` query can filter on `Id` and `Active` together, and returns the type the whole list gives. | `packages/quickbooks/src/client.ts` `accountById` | `sandbox.qbo-live.ts` |

**Evidence by hand.** On 2026-12-19 the owner ran `sandbox-checks.ts` against
the sandbox, whose books were already closed at 2026-09-30 with a password.
QBO-06 passed (`Preferences` read as one row, `BookCloseDate` read as the date),
QBO-07 passed (a create dated 2026-09-30 was refused with 6210), and QBO-08
passed (created-since on `Deposit`, `Purchase`, `Bill` and `JournalEntry`,
oldest first). QBO-09's default page size was not exercised: the sandbox held
9 Deposits. `sandbox-setup` tops the sandbox up to 101 Deposits, and the
weekly QBO-09 check reads them with no `MAXRESULTS` and expects 100. The
1,000-row ceiling is not checked live.

QBO-12's checks look up the first nested Class and the first nested account the
sandbox lists. With none, the check reports "no sample".

**The QBO-01 check.** Intuit's floor is minor version 75: QuickBooks answers a
request below the floor at the floor, with no error and no deprecation header,
so no live request can tell whether the version the client sends is still
served. Once a quarter someone reads Intuit's minor-version page and confirms
75 is still supported and not scheduled for retirement.

## Gmail (the dev receipt mailbox)

The grant is `gmail.readonly`. If intake ever moves to `gmail.modify`, label
assumptions get rows then.

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| GMAIL-01 | The refresher's token names its mailbox and carries exactly `gmail.readonly`. | `gmail-refresher-function`, `lib/receipt/gmailToken.ts` | `mailbox.gmail-live.ts` |
| GMAIL-02 | With that token, changing a label is refused. | `docs/architecture/RECEIPT.md` "never labels, moves or deletes" | `message.gmail-live.ts` |
| GMAIL-03 | A request naming another mailbox as the Gmail user is refused. | `packages/receipt/src/lib/gmail.ts` `createGmailReader` | `mailbox.gmail-live.ts` |
| GMAIL-04 | `users.getProfile` returns `historyId` as a decimal string of an unsigned 64-bit number. | `packages/receipt/src/services/mailCheckpoint.ts` `isAfter` (BigInt compare) | `mailbox.gmail-live.ts` |
| GMAIL-05 | `history.list` from an unusable start id answers 404, or 400 naming `startHistoryId`. | `packages/receipt/src/lib/gmail.ts` | `mailbox.gmail-live.ts` |
| GMAIL-06 | `history.list` pages hold up to 500 records, oldest first. | `packages/receipt/src/services/mailIntake.ts` | `mailbox.gmail-live.ts` |
| GMAIL-07 | `messages.list` accepts `newer_than:30d -in:sent -in:drafts` and lists newest first. | `packages/receipt/src/lib/gmail.ts` `listRecent` | `mailbox.gmail-live.ts` |
| GMAIL-08 | The system labels `SENT`, `DRAFT`, `SPAM` and `TRASH` exist under those ids. | `packages/receipt/src/lib/gmail.ts` | `mailbox.gmail-live.ts` |
| GMAIL-09 | `format=raw` returns the whole RFC 822 message, base64url. | `packages/receipt/src/services/mailIntake.ts` capture | `message.gmail-live.ts` |
| GMAIL-10 | The topmost `Authentication-Results` header on inbound mail is Google's (`mx.google.com`), with one dmarc result and parseable dkim results. | `packages/receipt/src/services/mailIntake.ts` `dmarcAligned` | `message.gmail-live.ts` |
| GMAIL-11 | Gmail keeps about a week of history. | `packages/receipt/src/services/mailIntake.ts` (sweep fallback) | unchecked: Google's docs |

**No sample.** GMAIL-02, 09 and 10 need a real inbound message, and read the
newest one that arrived in the last seven days from a sender outside
`google.com`: Google's own notices to the mailbox are delivered inside Google
and carry no `Authentication-Results`. The dev mailbox keeps its mail, but a
quiet week leaves nothing that new to read. GMAIL-05 also needs a sample: Gmail
refuses only a start id older than the history it keeps, so a mailbox with no
mail older than 30 days may still accept id 1. With no sample the check reports
"no sample" rather than pass or fail; three runs in a row with no sample open an
issue for that ID, since three weeks with no mail most likely means delivery to
the dev mailbox broke.

GMAIL-06 reads one history page from 1,000 ids before the mailbox's current one,
or from the current id when Gmail no longer keeps that far back; GMAIL-06 and 07
check order only when the page or the last 30 days hold two or more entries.
GMAIL-02's label change names no label to add or remove, so it changes nothing
even if Gmail allowed it.

## Google Workspace Groups

These rows come from the membership-sync design and are checked against its
code once it merges; until then each Check reads `pending: group-sync`.

| ID | Assumption | Relied on by | Check |
|---|---|---|---|
| GWS-01 | The consent token carries only group-membership and read-only audit-report scopes. | the Google consent tool and refresher | pending: group-sync; tokeninfo |
| GWS-02 | A Groups-limited admin can list, insert and delete members of a group in the domain. | `@checkin/google-workspace` | pending: group-sync; on `citest-sync-1` |
| GWS-03 | Inserting a member twice answers 409, and deleting an absent one answers 404. | the group-sync apply step | pending: group-sync |
| GWS-04 | The Reports API (`activities.list`, groups application) records each change with its actor and time, within minutes. | group-sync ordering and attribution | pending: group-sync; find the run's own insert and delete and record the delay |
| GWS-05 | The Groups API cannot tell a self-removal from an admin removal. | group-sync removal handling | pending: group-sync; covered by GWS-04's actor field, once observed |
| GWS-06 | Directory write quotas are as Google documents them. | group-sync batching | pending: group-sync; unchecked, Google's docs |
| GWS-07 | Google removes a bouncing address from a group on its own. | group-sync bounce handling | pending: group-sync; unchecked, needs a real bounce |

## How the checks run

Today the Shopify suite and the Shopify checkout run, weekly, from the
`shopify` job of `.github/workflows/vendor-live.yml`
(`docs/ops/shopify-live-tests.md` covers them), the QuickBooks checks from
its `quickbooks` job, and the Gmail checks from its `gmail` job. The rest of
this section describes the weekly runner each vendor joins as its checks are
built. Nothing here touches a production account,
and the checks gate no deploy.

### One workflow

One workflow, `vendor-live.yml`, runs every vendor's checks on Mondays at 08:17
UTC and on demand (`workflow_dispatch`), one run at a time.

| Job | Gate | Runs |
|---|---|---|
| `shopify` | `vars.SHOPIFY_LIVE_ENABLED` | janitor (pre), `npm run test:shopify-live`, then the Playwright checkout, janitor (post, `always()`) |
| `quickbooks` | `vars.QBO_LIVE_ENABLED` | the token fetch, the guards (`live/guard.ts`), then `vitest run --config vitest.live.config.ts` in `packages/quickbooks` |
| `gmail` | `vars.GMAIL_LIVE_ENABLED` | the token fetch, the guards (`live/guard.ts`), then `vitest run --config vitest.live.config.ts` in `packages/receipt` |
| `workspace` | `vars.GWS_LIVE_ENABLED` | `vitest run --config vitest.live.config.ts` in `packages/google-workspace` |
| `report` | `always()` | files and closes issues (see Failure path) |

Each live suffix has its own runner config, and only that config matches it:

| Suffix | Config |
|---|---|
| `*.shopify-live.ts` | `checkin-app/jest.shopify-live.config.js` |
| `*.shopify-checkout.ts` | `checkin-app/playwright.shopify-live.config.ts` |
| `*.qbo-live.ts` | `packages/quickbooks/vitest.live.config.ts` |
| `*.gmail-live.ts` | `packages/receipt/vitest.live.config.ts` |
| `*.workspace-live.ts` | `packages/google-workspace/vitest.live.config.ts` |

Every other run stays blind to these files: the app's jest configs match
`*.test.ts`, each package's `vitest.config.ts` matches only its own `*.test.ts`
folders, and `playwright.config.ts` matches `*.e2e.ts`. Each runner writes a
JSON report, uploaded as an artifact the `report` job reads.

A vendor whose enable variable is not `true` is skipped. Once a vendor is on, it
stays on; if one is switched off anyway, `report` comments "checks disabled" on
that vendor's open issues and closes them, so a later re-enable starts from what
its first run finds.

A `workflow_dispatch` run on a branch can run only the `shopify` job. The
`quickbooks`, `gmail` and `workspace` jobs name the `vendor-live` environment,
which is limited to `main`, so GitHub refuses them on any other branch.

### The Shopify checkout (SHOP-14, 15, 16)

A Playwright spec, `checkin-app/shopify-live/checkout.shopify-checkout.ts`:

1. Creates a `citest-` product with one tracked variant, stock 3, `deny` policy,
   and reads `available`.
2. Opens the dev store's password-protected storefront, follows a cart link
   built the way the app builds one, with `Program_ID` and
   `CheckMeIn_Account_ID` attributes in the reserved `citest` id range, and pays
   with Shopify's Bogus gateway.
3. Finds the order through the Admin API by the product id, at the pinned API
   version, and asserts SHOP-15's fields.
4. Reads `available` again; SHOP-14 passes when it dropped by one.
5. Refunds the order with restock and reads `available` once more (SHOP-16).
   The app never fulfills a seat, so the line is unfulfilled and the restock
   type is `cancel`; Shopify documents `return` for delivered items only.
6. Cancels and deletes the order; the janitor deletes the product.

The spec never solves a bot challenge. If Shopify shows one, the spec stops and
the job reports "could not run". If Pay now does not reach the thank-you page,
the error names the URL path, whether Pay now is still enabled, the visible alert
text and the invalid fields, and the job uploads the page's aria snapshot
(`error-context.md`) as `shopify-checkout-error-context`, kept 14 days.

The checkout is retired if, in its first four weekly runs, two or more end red
or "could not run" for a cause in the spec or in Shopify's checkout pages (a
changed selector, a timeout, a bot challenge) rather than in a vendor assumption
a person confirms. Then one person runs the same checkout once by hand, the
register records it as `manual: <date>, redo yearly`, and SHOP-15 and 16 become
unchecked.

Steps 3, 5 and 6 need `write_orders` on the dev store's app; the production app
does not get it.

### Guards: three per vendor

Each vendor's checks refuse to start unless all three of its guards pass. Every
guard is a pure function covered by the normal unit run, as
`checkin-app/shopify-live/guard.ts`, `packages/quickbooks/live/target.ts` and `packages/receipt/live/target.ts` are, so what keeps the checks off production
is itself tested in CI.

| Vendor | 1. Never production | 2. Two keys | 3. Shape |
|---|---|---|---|
| Shopify | the production domain, a code constant, is refused | `SHOPIFY_STORE_DOMAIN` equals the `SHOPIFY_LIVE_ALLOWED_DOMAIN` variable; the `shopify` job sets the domain from that variable, so the check bites where the domain comes from the deployed dev app (dev setup, dev rebuild) | `*.myshopify.com` |
| QuickBooks | `assertQboTarget` with `CHECKIN_ENV=dev`: only the sandbox API host | the realm the refresher answers equals the `QBO_SANDBOX_REALM_ALLOWED` variable | `assertQboClientId`: the token is from development keys; `assertPayloadMarked` on every write |
| Gmail | the mailbox is not the `RECEIPT_PROD_MAILBOX_ADDRESS` variable | the mailbox the refresher answers equals the `GMAIL_LIVE_ALLOWED_MAILBOX` variable, which must be set | tokeninfo shows exactly `gmail.readonly`, so even a wrong mailbox cannot be changed |
| Workspace | the group is neither the members-list nor the newsletter address (variables) | the group equals one entry of the `GWS_LIVE_ALLOWED_GROUPS` variable, a comma-separated list of addresses compared whole and case-insensitively | the group's local part starts with `citest-` |

Each target is a repo variable, so a mistaken variable is what the guards stop.
In the `shopify` job the store domain is set from `SHOPIFY_LIVE_ALLOWED_DOMAIN`,
so the two-key check there compares that variable with itself; only the
production-domain constant and the `*.myshopify.com` shape can refuse a mistaken
value. The
other vendors' second key is what their refresher answers, which no variable
sets.

**QuickBooks sandbox state.** The sandbox books are closed, with "Required
password", at whatever date they show (2026-09-30 when the checks were built);
no person closes them for the checks. The sandbox holds one Customer named
`TEST-Vendorcheck Customer` for QBO-11, and at least 101 Deposits for QBO-09.
On the sandbox `createVendor` adds `TEST-` before it looks, so a sample
customer's name would match nothing.

**Sandbox reset.** Intuit can reset the sandbox at any time, which removes the
Customer, the Deposits and the closed books. The Customer is the sign of a
reset: every run's QBO-19 test looks it up, and when it is missing that test
fails with "QuickBooks sandbox was reset" and every other QuickBooks test is
skipped, so the run opens the one QBO-19 issue rather than one per check, and
the skipped checks open no "No sample" issue while QBO-19 fails. To recover,
run `npm run sandbox-setup -w @checkin/quickbooks`, or on dev the **Run a dev
setup script** workflow's `sandbox-setup`. It recreates the Customer, tops the
Deposits up to 101 (marked `TEST-Vendorcheck`, keyed under the `vendorcheck`
lane), and, while the books are open, reports the one step left for a person:
close the books in QuickBooks with "Required password" at a date before today.
The closing password is a QuickBooks setting the setup cannot make. If the
token is for another company (a new sandbox), the guard step refuses the run,
the run opens "could not run", and the log says to re-consent the dev
refresher, set `QBO_SANDBOX_REALM_ALLOWED`, and run `sandbox-setup`.

Every weekly run checks the closed path (it reads `BookCloseDate`, expects a
date before today, QBO-06, and expects a create dated on that date to fail with
6210, QBO-07) and the open path (a create dated today succeeds). The checks pick
the Bank, Income and Expense accounts they book to by type, so no sample-company
name is assumed. The checks' entries are keyed under their own lane
(`vendorcheck:<run>-<case>`), so the dev app's matcher never takes them for its
own, and carry `[checkin-test]`. They stay in the sandbox, about ten a week,
plus one `TEST-Vendorcheck <run>` Vendor; the client is create-only, and a
delete path only for tests would widen it.

### Credentials

QuickBooks refresh tokens rotate, and each dev refresher Lambda is the only
holder of its vendor's refresh token, so the checks never hold one. A GitHub
OIDC role, `checkin-ci-vendor-live-dev`, may only call `lambda:InvokeFunction`
on the dev QuickBooks and Gmail refreshers (and the dev Workspace refresher once
it exists), and the jobs ask each for `{"action": "current"}`. The role trusts
only jobs in the `vendor-live` GitHub environment, which is limited to `main`, so
a branch cannot assume it. GitHub creates a missing environment, unprotected,
the first time a job names it; the environment must exist with its branch limit
before the role trusts it.

| What | Kind | Who sets it |
|---|---|---|
| `SHOPIFY_LIVE_CLIENT_ID`, `SHOPIFY_LIVE_CLIENT_SECRET` | secret | repo admin |
| `SHOPIFY_LIVE_ALLOWED_DOMAIN` (the dev store's domain, which the `shopify` job targets), `SHOPIFY_LIVE_ENABLED` | variable | repo admin |
| `SHOPIFY_LIVE_STOREFRONT_PASSWORD` | secret | repo admin |
| `write_orders` on the dev store app; Bogus gateway on | store setting | dev-store admin |
| `checkin-ci-vendor-live-dev` role | infra | infra repo, applied by the infra operator |
| `vendor-live` environment, limited to `main` | repo setting | repo admin |
| `QBO_LIVE_ENABLED`, `QBO_SANDBOX_REALM_ALLOWED`, `QBO_DEV_CLIENT_ID`, `QBO_LIVE_REFRESHER_FN` | variable | repo admin, values from the dev task definition |
| Sandbox books closed, with "Required password", at a date before today | QuickBooks setting | Finance or the owner, once and after each sandbox reset (done: 2026-09-30) |
| Customer `TEST-Vendorcheck Customer`, and at least 101 Deposits | QuickBooks records | `sandbox-setup`, once and after each sandbox reset |
| `GMAIL_LIVE_ENABLED`, `GMAIL_LIVE_ALLOWED_MAILBOX` (the dev receipt mailbox), `RECEIPT_PROD_MAILBOX_ADDRESS`, `GMAIL_LIVE_REFRESHER_FN` | variable | repo admin |
| `GWS_LIVE_ENABLED`, `GWS_LIVE_ALLOWED_GROUPS`, the two list addresses, `GWS_LIVE_REFRESHER_FN` | variable | repo admin, after group sync merges |
| `citest-sync-1`, `citest-sync-2` groups | Workspace | a Workspace admin, once |

Every target (store domain, realm, client id, mailbox and group address) is a
repo variable; the workflow names variables only, and no address is committed.

A run costs about 15 runner-minutes, free because the repository is public; one
Bogus-gateway checkout on the free dev store; about 100 QuickBooks sandbox calls;
a few dozen Gmail and Workspace calls inside the free quotas; and three or four
Lambda invokes.

### Failure path

The `report` job runs `.github/scripts/vendor-issues.mjs`, which uses `gh` the
way the nightly browser-test job does.

- **Per assumption.** For each ID with a failing test, the script finds the open
  issue titled `Vendor assumption failing: <ID>` (label `vendor-assumption`) and
  comments on it, or creates it. For each ID whose tests all pass, it comments
  that the check passes again and closes the issue.
- **Could not run.** A vendor job that failed before its runner wrote a report
  (a guard refused, the token fetch failed, the checkout hit a bot challenge)
  opens or updates `Vendor checks could not run: <vendor>`, closed by that
  vendor's next run that reports. A vendor that could not run touches none of
  its per-assumption issues, so a dead runner neither opens nor closes them.
- **The checkout.** It runs in the `shopify` job, and its results join the
  suite's. When the suite reported but the checkout ran no test (its guard or
  password check refused, Chromium failed to install, or a bot challenge skipped
  it), the script opens or updates `Vendor checks could not run: shopify-checkout`,
  closed by the next run in which the checkout reports. That run opens no No
  sample issue for the checkout's IDs, but its report carries none of them, so
  the next two runs read it as a run with no sample for each.
- **No sample.** The script reads the previous two runs' reports (artifacts are
  kept 90 days); an ID with "no sample" in all three opens its issue with that
  reason.
- **Manual checks.** The first scheduled run of each quarter opens
  `Manual vendor checks due <YYYY>-Q<n>` (label `vendor-assumption`), listing
  every row whose Check is `manual:`, read from this register. A quarter whose
  issue exists, open or closed, gets no second one. Close it once each row is
  checked and its result recorded here.
- **Public text only.** The repository is public, so an issue body carries the
  ID, the assumption's one sentence, the test title, the run link and the
  commit; never a vendor's response body, since a QuickBooks fault or a Gmail
  message could carry names.
- **Errors.** The script reads every page of open issues. A `gh` call that
  fails for one issue does not stop the others; the run ends red, naming each
  action that failed. An earlier report that exists but fails to download
  leaves No sample unjudged for that vendor, and the run ends red saying so.

Only scheduled runs file issues; a `workflow_dispatch` run reports in its own
log, so checking a branch by hand never closes an issue `main` still fails.
