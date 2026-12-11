# Emailing the donor of a gift of goods

Design for #4109.

## Problem

When someone gives the org goods instead of money, finance accepts the gift in the app. Nobody
in the app then thanks the donor. Finance writes to each donor by hand, outside the app, so a
donor can be missed, thanked twice, or sent a letter that names a value, which a letter for a
gift of goods must never do.

## Objective

Once a gift of goods is accepted, the app emails its donor exactly once. The email describes the
goods and states no value. If the email can't go, a person sees why and can fix it. A gift that
was refused or returned, and any gift of money from the giving platform's file, gets nothing.

## Executive summary

- **Donors** of a gift of goods get one email after finance accepts the gift. It lists what they
  gave (quantity and description) and the date they gave it, and never a value.
- **People who record a gift** (by uploading a receipt marked as a gift, or by recording a gift
  that came without one) may enter the donor's email. "I am the donor" uses the uploader's own
  verified address.
- **Finance** sees each gift's letter on the gift's page: sent, sending, waiting for an address,
  or stuck. Finance can add or correct the address until the letter goes, or mark it "Thanked
  outside the app".
- **Sysadmins and the Board** edit the wording on Settings → Email Templates, like every other
  email. The template has no token for a value, so no edit can make the letter state one.
- **Problems list:** a letter that could not be handed to the outbox, or that the outbox could
  not send, is a stuck item with Retry, as other decision and money emails are.
- **Not changing:** acceptance, booking, capital review and stock. Gifts from the giving
  platform's file never get a letter. Direct gifts of money are not built; the design leaves
  room for them.
- **Cost:** one new table and one address column per gift table in the donations database, one
  address column on receipts, one template, two finance-only routes, and the gift page's letter
  panel.

## When it sends: on acceptance

The letter is owed when finance first accepts the gift, not when it books.

- The owner's decision ties the letter to acceptance.
- Acceptance is final: once accepted, a gift is never re-decided. So the letter can never
  contradict a later decision.
- Booking can wait days or weeks on capital review, an account rule, or closed books. None of that
  changes what the donor gave.

**The exact transition.** Every gift, with or without a receipt, is decided in one place:
`decide` in `packages/bulk-donation/src/services/inKindAcceptService.ts`, behind
`POST /api/donations/in-kind/receipt/[id]/decision` and
`POST /api/donations/in-kind/manual/[id]/decision`. Inside its transaction, `writeDecision`
updates the gift only where `decisionOutcome` is still null. The letter is owed when that write
changes one row **and** the outcome is `ACCEPTED`, in the same transaction, before
`IN_KIND_DECIDED` is recorded.

What does not owe a letter:

- **Re-accepting an accepted gift.** That path only changes the bucket, and returns before
  `writeDecision`. It owes nothing.
- **Refuse or return.** Nothing is owed.
- **A second decision.** `writeDecision` changes no row and the call answers 409. Nothing is owed.
- **Capital review, booking, and a later bucket change.** None of these runs `writeDecision`.

The gift goes through the same accept step whichever way it arrived: from a receipt that
workflow-mapping hands to donations, or recorded without a receipt on In-kind gifts. No other
path accepts a gift.

## The template

A new registry entry in `checkin-app/src/lib/email-templates/registry.ts`, key
`donation.inKindThanks`, sent through the email outbox, not `sendTemplated`.

| Token | Kind | Filled with |
|---|---|---|
| `{{donorName}}` | text | The donor's first and last name, then the company in brackets when one is recorded |
| `{{goods}}` | text | One line per gift line: quantity × description (the recorder's description, else the catalog name) |
| `{{dateGiven}}` | text | The receipt's date for a gift with a receipt; the date given for one without, as a written date |

There is **no value token**. Saving an override refuses any token the key does not allow, so no
edit can put a value, a total or a bucket into the letter. That is how "states no value" is held:
by the token list, not by review.

`{{goods}}` is one text token holding several lines, as the daily problems email's `{{items}}`
already does.

Default copy (the Board edits it on Settings → Email Templates):

> Subject: Thank you for your gift
>
> Dear {{donorName}},
>
> Thank you for your gift of goods, given on {{dateGiven}}:
>
> {{goods}}
>
> No goods or services were given in exchange for this gift.
>
> With thanks,

The organisation's name and branding come from the shared layout, as for every email. The last
sentence is in the default only if the owner agrees (question 4).

**Who may edit it:** the same as every template, sysadmins and the Board
(`PUT /api/settings/templates/[key]`). Settings → Email Templates lists it, previews it with
sample goods, and sends a test to the editor. Nothing per key changes the gate (question 3).

## Where the donor's address comes from

Today no gift has a donor address. A gift stores the donor's first name, last name and company,
nothing else.

Recommended (question 1): capture it where the donor is known, at entry.

- **Receipt marked as a gift, typed donor:** an optional "Donor's email" beside the donor's name,
  at upload and wherever the uploader sets the gift later.
- **Receipt marked as a gift, "I am the donor":** the uploader's own verified account address,
  read by the host when the donor is stored, as it reads the profile name today.
- **Gift recorded without a receipt:** an optional "Donor's email" on the "Record gift" form.
- **Finance**, on the gift's page, can add or correct the address until the letter has gone to the
  outbox.

The address is one more field of the donor. It is added to the shared donor schema
(`packages/receipt-types/src/in-kind-donor.ts`): optional, a valid address, trimmed and
lower-cased. It travels with the names through the receipt's donor hand-over to donations, and is
stored beside the names on the receipt, on the gift with a receipt, and on the gift without one.
It carries the names' tier, personal and finance-marked, so the donor's privacy rule holds without
a new grant: finance and the Board see it, operations and stock managers can enter it but not read
it back, and a bucket's approver never sees it.

### No address

Recommended (question 2): the letter waits on the gift's page as "Waiting for the donor's email".
It is not a failure, so it is not on the Problems list. The app never guesses an address and never
sends to the uploader or recorder in the donor's place.

From there finance either adds the address, which hands the letter over at once, or marks it
"Thanked outside the app". Both are recorded with who did it and when. So every state a letter can
reach has a way out in the app.

## Send path

Donations keeps its own database, so it can't write into the outbox's transaction. It follows the
pattern expense uses for its outcome emails (`packages/expense/src/lib/outcome-notices.ts`): the
letter is owed in the library's own transaction, then handed to the host, which writes it to the
outbox under a key the library fixes.

1. **Owed.** In `decide`'s transaction, accepting a gift writes one `InKindDonorLetter` row
   (`createMany` with `skipDuplicates`, unique on org, source and gift). The row commits or rolls
   back with the decision.
2. **Handed over right after commit.** `decide` calls `sendDonorLetters([gift])` after its
   transaction, best effort; it never fails the accept. With an address, it calls the host port
   `DonorLetterMail.post(letter, key)`. Without one, the row stays waiting.
3. **Host.** `checkin-app/src/lib/inKindDonorLetter.ts`, bound in
   `lib/bulkDonation/configure.ts`, fills the tokens and calls `postKeyed` with
   `key: "donation.inKindThanks"`, the donor's address and the library's key. The outbox renders the
   current copy, stores it, and sends it after the write.
4. **Done.** Once `post` returns, the row is stamped `handedOverAt`, and the gift's history gets
   `IN_KIND_DONOR_LETTER_HANDED_OVER`.
5. **Catch-up.** A daily sweep hands over every letter that has an address and has never been
   tried, oldest first, at most 50 a run. It runs as its own isolated step in the
   `reconcile-shopify` cron, beside expense's catch-up. It does not run in the QuickBooks posting
   cron, so a missing QuickBooks setting never holds a thank-you.

### Failures

- **The hand-over fails** (the host lookup or the outbox write throws). The row is stamped
  `firstFailedAt` (only if unset) and `failureReason`. It is a stuck item, "donor letter", on the
  Problems list, linked to the gift's page. Only a person's Retry tries it again, and the sweep
  never does.
- **The send fails, or gets no answer within 15 minutes.** This belongs to the outbox, as for every
  outbox email. The row is a stuck "email failed" or "email unconfirmed" item. Retry resends the
  stored copy under the same key, so the provider drops a duplicate within a day. Past a day the
  item warns that Retry may deliver a second copy. Dismiss takes it off.
- **Where it shows.** On the System Status Problems list and in the daily problems email. Not on
  Link Status: outbox sends don't log there, because the outbox row is the record. Retry and
  Dismiss are for sysadmins and the Board (nothing here posts to QuickBooks).
- **Privacy on the Problems list.** The stuck item's text and the outbox row's `about` name the
  gift ("for in-kind gift manual 12"), never the donor, because sysadmins read that list.
- **Gift page.** Shows the letter's state, read from the row and, once it is handed over, from
  `outboxStatesByKey`: waiting for an address, sending, sent, stuck (with the reason), dismissed,
  or thanked outside the app.

**Known limit:** the provider's bounce flag is kept per person, so a donor who is not a person in
the app isn't checked against it. A bounce after the provider accepts the letter isn't recorded,
and the letter shows sent. One letter goes per gift, so at most one email reaches a bad address.

## Idempotency

One letter per accepted gift, three ways:

- **One owed row.** It is written only on the null-to-ACCEPTED write, and the row is unique per
  gift. Re-saving acceptance, a replayed request, and a bucket change write none.
- **One outbox row.** The key is `in-kind-letter-<source>-<giftId>`. `postKeyed` keeps a row that
  already has the key, so a hand-over repeated after a crash, the sweep, or a Retry writes nothing
  new and sends only a row still pending.
- **One provider send.** The same key goes to the provider as `Idempotency-Key` on every try.

A row stamped `handedOverAt` or `thankedOutsideAt` is never handed over again. A corrected address
after the hand-over changes nothing: the letter has gone.

## Audit

In the gift's own history, shown on its page (donations' `recordEvent`):

- `IN_KIND_DECIDED` gains `letterOwed: true` on an accept. No new event, because it commits with
  the decision it is part of.
- `IN_KIND_DONOR_EMAIL_SET`: who set or changed the address, and when. The payload says the address
  was set or changed, and never holds the address itself.
- `IN_KIND_DONOR_LETTER_HANDED_OVER`: written by a person's call or by `system:donor-letter-sweep`.
- `IN_KIND_DONOR_LETTER_THANKED_OUTSIDE`: who marked it, and when.

The outbox row records the send itself: its template, recipient, copy, status and times.

## Direct gifts of money, later

None of this is built for money, but the shape takes it. A future gift of money owes its own letter
row in its own library and transaction. It gets its own template key, with an `{{amount}}` token,
because that letter states the amount. It is handed over through the same host port under its own
key. Gifts from the giving platform's file never owe a row: the owed row is written only in the
in-kind accept step, and nothing in the disbursement path writes one.

## Rules this touches

Already recorded, by owner decision. The design follows these and adds nothing to them:

- A gift of goods gets no donor letter before it is accepted.
- A letter for a gift of goods describes the goods and states no value.
- A gift that arrives through the giving platform's file never gets a letter or email.
- A direct gift of money, once recorded in the app, gets a letter that states its amount.
- Accepting a gift is final.
- Donors are shown to no one beyond finance and the Board.

App-wide principles it applies:

- **Email.** Every email is one of two kinds, and this one is the decision-or-money kind. No answer
  is unknown, not failed.
- **Failures wait for a person.** A stuck item stays put until a person retries it; there is one
  Problems list; Retry is for sysadmins or the Board.
- **Apply once.** A repeat does nothing, and a catch-up only finishes what is missing.
- **Fail closed.** No address means no send, never a guessed one.
- **Repair.** Every state a person can reach has a way out in the app.
- **Accountability.** A system actor names itself, and an audit row commits with its change.
- **Capture a fact where it is known.**

### Proposed rule text

For the session that keeps the rules register to record. Only the first two lines rest on owner
decisions already made. The rest wait on the answers below.

1. "Once a gift of goods is accepted, the app emails its donor once. A gift that is refused or
   returned gets nothing." (Owner: the app emails in-kind donors, only after acceptance; once,
   under the apply-once principle.)
2. The recorded line that finance sends the letter outside the app for now is retired when this
   ships.
3. After question 3: "Sysadmins and the Board may edit the donor letter's wording."
4. After question 2: "Finance may give a donor letter its address, or mark it thanked outside the
   app, until it is sent."

## Questions for the owner

1. **Where does the donor's address come from?** *Recommended:* entered where the donor is known:
   optional at upload and on "Record gift", the uploader's own address for "I am the donor", and
   finance can add or correct it on the gift's page. *Leaner alternative:* finance types it on the
   gift's page only. That leaves the receipt and the donor hand-over unchanged, but asks finance
   for a fact the recorder knows.
2. **What happens when there is no address?** *Recommended:* the letter waits on the gift's page,
   not on the Problems list. Finance adds the address, which sends it, or marks it "Thanked outside
   the app". Both are recorded.
3. **Who may edit the template?** *Recommended:* sysadmins and the Board, like every other template.
   Letting finance edit this one key would need a per-key gate, which the templates tab doesn't
   have.
4. **Should the default wording include "No goods or services were given in exchange for this
   gift"?** *Recommended:* yes. Tax rules expect that statement in a written acknowledgement, and
   the Board can still edit it.
5. **Where do donors' replies go?** *Recommended:* a `Reply-To` of the finance list, so a reply
   reaches someone who can answer it. While that address is unset the header is left off; Settings →
   Email already shows the unset address in red.
6. **Do gifts accepted before this ships get a letter?** *Recommended:* no. Finance thanked them
   outside the app, and a late automatic letter could thank someone twice.

## Build plan

Two PRs, in this order.

1. **Registry PR (the boundary change, on its own).** Add
   `POST /api/donations/in-kind/receipt/[id]/donor-letter` and
   `POST /api/donations/in-kind/manual/[id]/donor-letter` to `security/registry/donation.ts`,
   authorize `finance`, with a reply carrying the letter's state and no donor. Add the letter's state
   to the gift detail view's classification. No route file exists yet, so the entries are inert.
2. **Feature PR (based on `main` after step 1 merges, not stacked on it).**
   - **Migrations, all additive and nullable, so the code still serving during the deploy reads
     and writes as before:**
     - donations: a `donor_email` column on `in_kind_donations` and on
       `manual_in_kind_donations`, and a new `in_kind_donor_letters` table (org, source, gift, unique
       together; `handed_over_at`, `thanked_outside_at`, `thanked_outside_by_user_id`,
       `first_failed_at`, `failure_reason`, `created_at`);
     - receipt: a `donor_email` column on `receipts`.

     Old code never reads the new columns, and nothing reads the table until this code runs.
     Gifts accepted before the deploy have no row (question 6).
   - The shared donor schema's optional email. The upload and gift-recording forms. "I am the donor"
     filled from the uploader's verified address (the receipt principal gains `email`).
   - The owed row in `decide`, `sendDonorLetters`, the sweep, the stuck item "donor letter" with
     Retry in donations' `stuckItems.ts`, and the two `donor-letter` routes (set the address, or mark
     thanked outside).
   - The `DonorLetterMail` port in `contract.ts`, the host's `lib/inKindDonorLetter.ts`, and the
     binding.
   - The template's registry entry.
   - The gift page's letter panel.
   - Tests:
     - accepting owes exactly one letter, and re-accepting, refusing, returning and a second
       decision owe none;
     - the template's tokens include nothing about money;
     - a repeated hand-over writes one outbox row;
     - with no address the letter waits and is not stuck;
     - a failed hand-over is stuck, and Retry clears it;
     - the stuck item's text names no donor;
     - the new routes refuse anyone but finance;
     - the host sends the letter to the donor's address and to no one else.
