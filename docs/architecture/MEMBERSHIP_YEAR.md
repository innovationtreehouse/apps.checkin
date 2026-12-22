# A membership application's year

Every joining application and every renewal is for one membership year. The
year is stored on the application when it opens and never changes. Nothing
works it out again from a timestamp.

A year is named by the calendar year its boundary opens in: 2026 is 2026-2027.

## Two years on an application

`OrgMembershipProcess` carries two year fields with different meanings.

| Field | Meaning | Written |
|---|---|---|
| `membershipYear` | The year the application, renewal or agreement is for | Once, in the same `create` that opens the row |
| `appliesToYear` | The year a payment bought | By the payment step: the Shopify line's year, or the Board's year on a manual payment. A payment that names no year records the application's `membershipYear` |

They usually match. They differ when the Board records a payment for a
different year than the application's, which needs an explicit acknowledgement
(below). Neither field is rewritten to match the other.

The database requires `membershipYear` on `INITIAL`, `RENEWAL`,
`PERSON_AGREEMENT` and `MEMBERSHIP_RESIGN` rows (check constraint
`process_has_year`). It is null on `PERSON_BG` and `KEY_VOLUNTEER_AGREEMENT`.
Household code narrows the nullable Prisma type with `householdYear` in
`lib/membership/lifecycle.ts`.

## Writers

| Row | Year stamped |
|---|---|
| Joining application (`startIntake`, or the Board's grant opening one) | The live year on the org's calendar day |
| Renewal from the renewal sweep | The coming year the sweep opens |
| Renewal from the Board's grant or a lead's own open | The live year; out of season that is the year in progress |
| Household re-sign (`MEMBERSHIP_RESIGN`) | The live year it re-signs |
| Adult's agreement (`PERSON_AGREEMENT`), nightly pass or engagement | The household's latest paid year: the highest `appliesToYear` among its settled applications |
| Adult's agreement on new-member activation | The activating application's `appliesToYear` |
| Adult's agreement opened by the Board | The year the Board picks; required, no default |

A household application never opens without a year: with no membership-year
boundary configured, `startIntake` and the Board's grant refuse ("Membership
year isn't set up yet; contact the Board."), and the renewal sweep does nothing.

## Readers of `membershipYear`

- **Check threshold** (`checkValidForApplication`): the year paid for, else the
  year applied for. A household with no open application is measured against
  the live year on the org's day.
- **"Won't renew" marker**: a renewal is flagged when its year is the year the
  household said it won't renew into.
- **Reopen**: a closed household application is refused once the next year's
  renewal window has opened. An agreement is refused once its year has ended.
- **Renewal banner**: due at the boundary that opens the renewal's year; it
  reads "was due" once that date has passed.
- **Checkout**: sells the variant for the application's year, never another
  year's. No link when that year has ended, has no product, or its product is
  archived or deleted in Shopify; the Board sees a red chip per affected year.
  A volunteer family also gets no link while its fee differs from the standard
  fee and no volunteer discount code is set. When the two fees are equal, its
  link carries no code.
- **Payment-plan request**: records the application's year; approval certifies
  that year and refuses it once ended.
- **Closing an earlier renewal**: opening a renewal closes the household's
  in-flight renewals for an earlier year. The sweep treats a household with an
  in-flight renewal for the coming year as already handled.
- **Agreements**: an agreement counts for a year only if its `membershipYear`
  is that year. The compliance list and the needs-to-re-sign list compare it
  with the household's latest paid year; an adult whose household has paid for
  no year is not asked to re-sign. At year end the nightly pass closes every
  agreement for that year still unsigned.
- **Signing request expiry**: Zoho expires a signing request 15 days after it
  is sent (`CONTRACT_EXPIRATION_DAYS`), and Zoho sends its own reminders. On the
  night an open, unsigned request crosses 15 days, the daily Problems email
  lists it and copies the Board: the agreement, the addressee's name and person
  id, and the day it was sent. The send time is the request's `zohoClaimedAt`,
  so the check calls no Zoho API. Each night covers the time since the last
  nightly run that completed, or the last 24 hours with none recorded, so a
  request is listed once, even after a night that crashed. There is no chip or nav badge. The next "sign" click still replaces a
  dead request with a fresh one, which starts its own 15 days.

Every "settled for this year" query (valid-through, member pricing, households
list, outreach audience, renewal-sweep skip, badge roster) reads
`appliesToYear`, paired with a paid status.

## A payment for a different year

The Board's grant and certify dialogs name the year a payment is for. When it
differs from the application's year, the dialog shows a warning and Confirm
stays disabled until the Board member ticks the acknowledgement. The server
refuses a mismatched year without `acknowledgeYearMismatch: true` (409), and
the audit row records both years.

Example: an application for 2025 whose payment the Board maps to 2026 keeps
`membershipYear` 2025 and gets `appliesToYear` 2026. The household is a member
through the end of 2026-2027, and is judged against the 2026 check threshold.
