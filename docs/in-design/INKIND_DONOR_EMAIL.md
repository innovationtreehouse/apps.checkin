# Emailing the donor of a gift of goods

Design for #4109.

## Problem

When someone gives the org goods instead of money, finance accepts the gift in the app, and then
nobody in the app thanks the donor. Finance writes to each donor by hand, outside the app. So a
donor can be missed, thanked twice, or sent a letter that names a value, which a letter for a gift
of goods must never do.

## Objective

Once a gift of goods is accepted, the app emails its donor exactly once. The email describes the
goods and states no value. If it can't go, a person sees why and can retry it. Nothing is sent for
a gift that is refused or returned, for a donor who has no email and wants no gift receipt, or for
any gift of money from the giving platform's file.

## Executive summary

- **Donors** of a gift of goods get one email after finance accepts the gift. It thanks them for
  what they gave, on the date they gave it, and never names a value. It states the org's
  tax-exempt status and Employer Identification Number (EIN), and that the donor received no goods
  or services in return. Replies go to finance.
- **People who record a gift** must enter the donor's email, whether they upload a receipt marked
  as a gift or record a gift that came without one. "I am the donor" fills in the uploader's own
  verified address. The only way around the address is one box: "Donor has no email and doesn't
  want a gift receipt". No letter is owed for such a gift, and the gift records that.
- **Finance** can correct the donor's email on the gift's page. The page shows the letter's state.
- **Sysadmins and the Board** edit the wording on Settings → Email Templates, like every other
  email. The template has no token for a value. They set the org's EIN on Settings → Email. Until
  it is set, no letter is sent.
- **Problems list:** a letter that could not be handed to the outbox, or that the outbox could not
  send, is a stuck item with Retry, as other decision and money emails are.
- **Not changing:** acceptance, booking, capital review and stock. Gifts from the giving platform's
  file never get a letter. Gifts accepted before this ships get none. Direct gifts of money are not
  built; the design leaves room for them.
- **Cost:**
  - one new table, plus an address column and a no-email flag on each gift table, in the donations
    database;
  - an address column and a no-email flag on receipts;
  - an EIN setting;
  - one template;
  - two finance-only routes;
  - the gift page's letter panel.

## When it sends: on acceptance

The letter is owed when finance first accepts the gift, not when the gift books.

- The owner's decision ties the letter to acceptance.
- Acceptance is final: once accepted, a gift is never re-decided, so the letter can never
  contradict a later decision.
- Booking can wait days or weeks on capital review, an account rule or closed books. None of that
  changes what the donor gave.

**The exact transition.** Every gift, with or without a receipt, is decided in one place: `decide`
in `packages/bulk-donation/src/services/inKindAcceptService.ts`. Two routes reach it:
`POST /api/donations/in-kind/receipt/[id]/decision` and
`POST /api/donations/in-kind/manual/[id]/decision`. Inside its transaction, `writeDecision` updates
the gift only where `decisionOutcome` is still null. The letter is recorded when that write changes
one row and the outcome is `ACCEPTED`. It is recorded in the same transaction, before
`IN_KIND_DECIDED`.

None of these records a letter:

- **Re-accepting an accepted gift.** That path only changes the bucket, and it returns before
  `writeDecision`.
- **Refuse or return.**
- **A second decision.** `writeDecision` changes no row and the call answers 409.
- **Capital review, booking, and a later bucket change.** None of them runs `writeDecision`.

A gift goes through the same accept step whichever way it arrived: from a receipt that
workflow-mapping hands to donations, or recorded without a receipt on In-kind gifts. No other path
accepts a gift.

## The donor's address

Today a gift records only the donor's first name, last name and company.

**Required at entry.** Every gift of goods carries one of two things: the donor's email, or the
box "Donor has no email and doesn't want a gift receipt". The box is the only way to leave the
address out. Both always appear together, never as separate options.

- **Receipt marked as a gift, typed donor.** "Donor's email" sits beside the donor's name, at
  upload and wherever the uploader sets the gift later. The box sits next to it.
- **Receipt marked as a gift, "I am the donor".** The host fills in the uploader's own verified
  account address when it stores the donor, as it reads the profile name today. An uploader with no
  verified address is refused, and is told to tick the box or name the donor's address another way.
- **Gift recorded without a receipt.** "Donor's email" and the box appear on the "Record gift"
  form.

The shared donor schema (`packages/receipt-types/src/in-kind-donor.ts`) carries the pair, so
upload, the receipt's donor hand-over and donations all refuse a donor that has neither. A valid
address is trimmed and lower-cased; ticking the box clears any address.

**Finance corrects it** on the gift's page with the same pair, at any time. A correction made
before the letter is handed over reaches the letter. One made after it has gone changes nothing.

**Where it is stored:** beside the names, on the receipt, on the gift with a receipt, and on the
gift without one. It carries the names' tier, personal and finance-marked, so the donor's privacy
rule holds without a new grant. Finance and the Board see it. Operations and stock managers can
enter it but not read it back. A bucket's approver never sees it.

**Gifts recorded before this ships** have neither, and accepting one is refused with "Add the
donor's email, or tick 'Donor has no email and doesn't want a gift receipt', on the gift's page
first". So every accepted gift has one or the other.

## What the letter owes

At acceptance, the decision writes one `InKindDonorLetter` row for the gift:

- **With an address**, the row is owed and is handed to the outbox.
- **With the box ticked**, the row is written already closed as `notOwedAt`, with reason
  `donor_no_email`. That is the gift's record that no letter goes, as the owner asked.
  `IN_KIND_DECIDED` carries `letter: "not_owed"` in its payload.

Either way the gift has exactly one row, and its page says which.

## The template

A new registry entry in `checkin-app/src/lib/email-templates/registry.ts`, key
`donation.inKindThanks`. It is sent through the email outbox, not `sendTemplated`.

| Token | Kind | Filled with |
|---|---|---|
| `{{goods}}` | text | The goods: quantity × description, one gift line after another (the recorder's description, else the catalog name) |
| `{{dateGiven}}` | text | The receipt's date for a gift with a receipt, or the date given for one without, as a written date |
| `{{orgName}}` | text | The org's name |
| `{{taxIdNumber}}` | text | The org's EIN |
| `{{donorName}}` | text | The donor's first and last name, then the company in brackets when one is recorded |

There is **no value token**. Saving an override refuses any token the key does not allow, so no
edit can put a value, a total or a bucket into the letter. "States no value" is held by the token
list, not by review.

Default copy, the owner's wording. The Board edits it on Settings → Email Templates.

> Subject: Thank you for your gift to {{orgName}}
>
> Thank you for your donation of {{goods}} on {{dateGiven}} to benefit the programs at the
> {{orgName}}. Your contribution is greatly appreciated! {{orgName}} is a non-profit corporation and
> is tax-exempt under Section 501(c)(3) of the Internal Revenue Code. Our Employer Identification
> Number is {{taxIdNumber}}.
>
> We have not given you any goods or services as a direct result of your contribution to the
> {{orgName}}.
>
> Thank you very much for your support!

`{{donorName}}` is allowed so the Board may add a greeting; the default doesn't use it.
`{{goods}}` joins the lines into the sentence ("2 × drill press, 1 × shop vacuum"). The branded
layout around the body is the shared one every email uses.

**Who may edit it:** sysadmins and the Board, as for every template
(`PUT /api/settings/templates/[key]`). Settings → Email Templates lists it, previews it with sample
goods, and sends a test to the editor.

### Where the org name and EIN come from

- **Org name:** the deployment's `Org` row, read through `getOrg()` in
  `checkin-app/src/lib/components/host.ts`, which every library already receives. No new setting.
  It is the name seeded for the deployment. If the letter needs a legal name different from it,
  that is a later setting.
- **EIN:** none exists in the app today. Add `taxIdNumber` to `BoardSettings` (public tier: an EIN
  is published on the org's filings). Sysadmins and the Board edit it on Settings → Email, through
  that page's existing `PUT`. Like the system addresses, it shows red there and on System Status
  while unset.
- **While the EIN is unset, no letter is handed over.** An unconfigured setting does not act, and
  the app never sends the sentence with a blank. Owed letters wait, and the daily hand-over sends
  them once the EIN is set. So the code can merge before the setting is filled in prod, because
  while it is unset the app behaves as it does today: no letter goes. The gift's page shows
  "Waiting for the org's EIN on Settings → Email".

## Send path

Donations keeps its own database, so it can't write into the outbox's transaction. It follows the
pattern expense uses for its outcome emails (`packages/expense/src/lib/outcome-notices.ts`). The
letter is owed in the library's own transaction, then handed to the host, which writes it to the
outbox under a key the library fixes.

1. **Owed.** In `decide`'s transaction, the row is written as above (`createMany` with
   `skipDuplicates`, unique on org, source and gift).
2. **Handed over right after commit.** `decide` calls `sendDonorLetters([gift])` after its
   transaction. It is best effort and never fails the accept. It reads the gift's current address,
   then calls the host port `DonorLetterMail.post(letter, key)`.
3. **Host.** `checkin-app/src/lib/inKindDonorLetter.ts` is bound in `lib/bulkDonation/configure.ts`.
   It reads the EIN, and returns "held" while the EIN is unset. Otherwise it fills the tokens and
   calls `postKeyed` with `key: "donation.inKindThanks"`, the donor's address, the library's key,
   and a `Reply-To` header of the finance list (below). The outbox renders the current copy, stores
   it with the header, and sends it after the write.
4. **Done.** Once `post` returns, the row is stamped `handedOverAt`, and the gift's history gets
   `IN_KIND_DONOR_LETTER_HANDED_OVER`. A "held" answer leaves the row owed, with no failure
   recorded.
5. **Catch-up.** A daily sweep hands over every owed letter not yet handed over and with no failure,
   oldest first, at most 50 a run. It runs as its own isolated step in the `reconcile-shopify` cron,
   beside expense's catch-up. It does not run in the QuickBooks posting cron, so a missing
   QuickBooks setting never holds a thank-you.

### Reply-To: the finance list

Replies go to finance's list address (`financeAlertEmailAddress`, "finance" in `emailList`). The
host reads it at hand-over, and the header is stored on the outbox row, so a Retry resends the same
copy. While that address is unset the header is left off.

Today every send gets the Board's general Reply-To from Settings → Email, as Resend's `replyTo`
field. `deliverEmail` in `lib/emailTransport.ts` changes so that a `Reply-To` in the row's own
headers wins over the general one, and the message never carries two. With the finance list unset,
the letter falls back to the general Reply-To, like every other email.

### Failures

- **The hand-over fails,** because the host lookup or the outbox write throws. The row gets
  `firstFailedAt` (only if unset) and `failureReason`. It is a stuck item, "donor letter", on the
  Problems list, linked to the gift's page. Only a person's Retry tries it again; the sweep never
  does.
- **The send fails, or gets no answer within 15 minutes.** This belongs to the outbox, as for every
  outbox email: the item is "email failed" or "email unconfirmed". Retry resends the stored copy
  under the same key, so the provider drops a duplicate within a day. Past a day, the item warns that
  Retry may deliver a second copy. Dismiss takes it off.
- **Where it shows.** On the System Status Problems list and in the daily problems email. It is not
  on Link Status: outbox sends don't log there, because the outbox row is the record. Retry and
  Dismiss are for sysadmins and the Board, since nothing here posts to QuickBooks.
- **Privacy on the Problems list.** Sysadmins read that list, so the stuck item's text and the
  outbox row's `about` name the gift ("for in-kind gift manual 12"), never the donor.
- **Gift page.** Shows the letter's state, read from the row and, once it is handed over, from
  `outboxStatesByKey`. The states are:
  - not owed: the donor has no email and wants no gift receipt;
  - waiting for the org's EIN;
  - sending;
  - sent;
  - stuck, with the reason;
  - dismissed.

**Known limit:** the provider's bounce flag is kept per person, so a donor who is not a person in
the app isn't checked against it. A bounce after the provider accepts the letter isn't recorded, and
the letter shows as sent. One letter goes per gift, so at most one email reaches a bad address.

## Idempotency

One letter per accepted gift, at three levels:

- **One row.** A row is written only on the change from no decision to ACCEPTED, and it is unique
  per gift. Re-saving acceptance, a replayed request and a bucket change write none.
- **One outbox row.** Its key is `in-kind-letter-<source>-<giftId>`. `postKeyed` keeps a row that
  already has the key. So a hand-over repeated after a crash, by the sweep or by a Retry writes
  nothing new, and sends only a row still pending.
- **One provider send.** The same key goes to the provider as `Idempotency-Key` on every try.

A row stamped `handedOverAt` or `notOwedAt` is never handed over again.

## Audit

These are recorded in the gift's own history, shown on its page, through donations' `recordEvent`:

- `IN_KIND_DECIDED` gains `letter: "owed"` or `letter: "not_owed"` on an accept. It needs no
  separate event, because it commits with the decision it is part of.
- `IN_KIND_DONOR_EMAIL_SET` records who set, changed or cleared the address (by ticking the box),
  and when. The payload never holds the address.
- `IN_KIND_DONOR_LETTER_HANDED_OVER` is written by a person's call or by
  `system:donor-letter-sweep`.

The outbox row records the send itself: its template, recipient, copy, Reply-To, status and times.

## Direct gifts of money, later

None of this is built for money, but the design has room for it.

- **Where the letter is owed.** A future gift of money owes its own letter row, in its own library
  and transaction.
- **Template.** It gets its own key, with an `{{amount}}` token and the same `{{orgName}}` and
  `{{taxIdNumber}}`, because that letter states the amount.
- **Sending.** It is handed over through the same host port, under its own key.

The owner's wording for money, for that template's default:

> Thank you for your donation of {{amount}} on {{dateGiven}} to benefit the programs at the
> {{orgName}}. Your contribution is greatly appreciated! {{orgName}} is a non-profit corporation and
> is tax-exempt under Section 501(c)(3) of the Internal Revenue Code. Our Employer Identification
> Number is {{taxIdNumber}}.
>
> We have not given you any goods or services as a direct result of your contribution to the
> {{orgName}}.
>
> Thank you very much for your support!

Gifts from the giving platform's file never owe a row. The row is written only in the in-kind
accept step, and nothing in the disbursement path writes one.

## Rules this touches

Already recorded, by owner decision. The design follows these:

- A gift of goods gets no donor letter before it is accepted.
- A letter for a gift of goods describes the goods and states no value.
- A gift that arrives through the giving platform's file never gets a letter or email.
- A direct gift of money, once recorded in the app, gets a letter that states its amount.
- Accepting a gift is final.
- Donors are shown to no one beyond finance and the Board.

App-wide principles it applies:

- **Email.** Every email is one of two kinds, and this one is the decision-or-money kind. No answer
  is unknown, not failed. Every system address is set, or shows red until it is.
- **Failures wait for a person.** A stuck item stays put until a person retries it. There is one
  Problems list, and Retry is for sysadmins or the Board.
- **Apply once.** A repeat does nothing, and a catch-up only finishes what is missing.
- **Fail closed.** An unconfigured setting does not act, so no letter goes without the EIN.
- **Accountability.** A system actor names itself, and an audit row commits with the change it
  records.
- **Capture a fact where it is known.**

### Proposed rule text

These are for the session that keeps the rules register to record. Each rests on the owner's
answers to this design.

1. "Once a gift of goods is accepted, the app emails its donor once. A gift that is refused or
   returned gets nothing."
2. "A gift of goods records its donor's email, unless the donor has no email and doesn't want a gift
   receipt. Then no letter is sent, and the gift records that."
3. "Finance may correct a gift donor's email."
4. "Sysadmins and the Board may edit the donor letter's wording, and set the org's EIN."
5. Retire the recorded line that finance sends the letter outside the app for now, once this ships.

## Decisions taken

The owner answered the design's questions:

1. The donor's email is required at upload and on "Record gift". "I am the donor" fills in the
   uploader's verified address. Finance can correct it on the gift's page. The only way around it is
   one box, "Donor has no email and doesn't want a gift receipt"; the address and the box always
   appear together.
2. An address is missing only when that box is ticked. Then no letter is owed, and the gift records
   that.
3. Sysadmins and the Board edit the template, like every template.
4. The letter says that no goods or services were given, in the owner's wording above.
5. Replies go to the finance list. The header is left off while that address is unset.
6. Gifts accepted before this ships get no letter.

## Build plan

Two PRs, in this order.

1. **Registry PR, the boundary change on its own.**
   - Add `POST /api/donations/in-kind/receipt/[id]/donor-email` and
     `POST /api/donations/in-kind/manual/[id]/donor-email` to `security/registry/donation.ts`,
     authorize `finance`. The reply carries the letter's state and no donor.
   - Add the letter's state to the gift detail view's classification.

   No route file exists yet, so the entries are inert.
2. **Feature PR, based on `main` once step 1 merges, not stacked on it.**
   - **Migrations.** All are additive: a nullable column, or a boolean with a default. The code still
     serving during the deploy reads and writes as before.
     - Donations: `donor_email` and `donor_no_email` (default false) on `in_kind_donations` and
       `manual_in_kind_donations`, and a new `in_kind_donor_letters` table. The table holds org,
       source and gift (unique together), `handed_over_at`, `not_owed_at`, `first_failed_at`,
       `failure_reason` and `created_at`.
     - Receipt: `donor_email` and `donor_no_email` on `receipts`.
     - Checkin: `tax_id_number` on `board_settings`.

     Old code never reads the new columns, and nothing reads the table until this code runs. Gifts
     accepted before the deploy have no row, so they get no letter.
   - **Entry.** The shared donor schema's address-or-box pair; the upload and "Record gift" forms;
     "I am the donor" filled from the uploader's verified address (the receipt principal gains
     `email`). Accept refuses a gift with neither.
   - **Owing and handing over.** The row in `decide`, `sendDonorLetters`, the sweep, the stuck item
     "donor letter" with Retry in donations' `stuckItems.ts`, and the two `donor-email` routes.
   - **Host side.** The `DonorLetterMail` port in `contract.ts`, the host's
     `lib/inKindDonorLetter.ts`, and its binding.
   - **Template and settings.** The template's registry entry, the EIN on Settings → Email with its
     red unset state on System Status, and a header `Reply-To` winning in `deliverEmail`.
   - **Gift page.** The letter panel.
   - **Tests:**
     - accepting owes exactly one row; re-accepting, refusing, returning and a second decision owe
       none;
     - the box gives a closed "not owed" row and no outbox row;
     - a donor with neither address nor box is refused at upload, at "Record gift", over the donor
       hand-over, and at accept;
     - the template's tokens include nothing about money;
     - with the EIN unset nothing is handed over, and setting it lets the sweep send;
     - a repeated hand-over writes one outbox row;
     - a failed hand-over is stuck, and Retry clears it;
     - the stuck item's text names no donor;
     - the Reply-To is the finance list when set, and the message never carries two;
     - the new routes refuse anyone but finance.
