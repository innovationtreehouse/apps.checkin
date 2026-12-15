# Email templates

Every email the app sends goes through one door, `sendTemplated` in
`checkin-app/src/lib/email-templates/send.ts`. The Board can change any email's subject and
body without a code change or a deploy, and every email gets the same branded layout.

## Where the copy lives

- **The registry** (`email-templates/registry.ts`) holds one entry per email key, such as
  `membership.welcome`. An entry names the tokens the email may use, sample values for the
  preview, and the default subject and body. The registry is the only per-key code.
- **The `EmailTemplate` table** holds the Board's overrides, one row per key. The table starts
  empty, and no migration seeds it. A row exists only once someone saves an override.

`sendTemplated` sends the row's subject and body, and falls back to the registry default for
whichever of the two is missing or blank, so an email is never sent blank. Because nothing
copies the defaults into rows, a wording fix in the registry reaches every email the Board has
not edited.

## What an editor can write

A body is plain text with `{{tokens}}`, never HTML. A blank line starts a paragraph, a single
newline is a line break, and a paragraph that is empty once its tokens are filled is dropped.
The HTML shell, the branding and the links come from code. Editors have no way to author HTML,
so saved copy cannot inject markup or break the layout.

- **Text tokens** are HTML-escaped in the body. The subject is not HTML, so tokens go into it
  unescaped, and "Arts & Crafts" arrives intact.
- **Link tokens** render as a link whose URL comes from the sending code. Its label ("Review
  application", "View your trusted adults") is fixed per key in the registry, next to the
  destination it names, so an editor cannot mislabel a link. Changing a label is a code change.
  A link token with no label shows its URL.
- **Saving** rejects any `{{token}}` the key does not allow.

Where a sentence depends on reconciliation detail rather than Board-tuned copy, the code fills
a text token. `board.paymentException` is the example: the one-line description of each
exception kind (`EXCEPTION_BLURB` in `membership/boardAlerts.ts`) fills `{{blurb}}`, and the
Board edits the sentence around it.

## What stays with the caller

`sendTemplated` owns copy, rendering and sending, nothing else.

- **Notification preferences** are per flow and per recipient, so the caller checks them
  before it calls `sendTemplated`.
- **The result** is the `sendEmail` boolean, and callers that retry a failed send branch on it.
  `sendTemplated` never rejects.

## Who receives a group email

An email meant for a role goes through `emailList` (`checkin-app/src/lib/emailRecipients.ts`)
as one send to that role's list address on Settings → Email: finance, the Board, the
sysadmins or the background-check reviewers. A list address is a group address, so no
personal opt-out applies. When the address is unset, or the mail provider reported it as a
bounce, nothing is sent and the gap is logged; Settings → Email and System Status show it too.
An outbox email to an unset or bounced list is instead a stuck item, whose Retry reads the
address again, and an outbox email to a list is not sent while the list is marked. A bounce
marks the list until its address is changed on Settings → Email, or a person confirms there that
it is fixed. Which list a key goes to is set by its sender's code, not by the template.

## Decision and money emails go through the outbox

A membership or Board email about a decision or money is not sent by `sendTemplated`. It
goes through the email outbox (`checkin-app/src/lib/emailOutbox.ts`), which renders the same
registry copy and keeps it as an `EmailOutbox` row:

- **Written with the decision.** `enqueueTemplated(tx, …)`, `enqueueToList` and
  `enqueueToHouseholdLeads` write the row through the caller's client, so inside its
  transaction the email commits or rolls back with the decision. `deliverOutbox` sends it after
  commit. `emailListDecision` does both for a caller with no transaction of its own.
  `withdrawOutbox` deletes a row no send has taken yet, for an email a later step replaces.
- **One key per email.** Each row carries a key, and Resend's `Idempotency-Key` is derived from it and
  the address: the same on every try to one address. When a person's address is corrected or they
  are merged into another person, their unsent and stuck emails move to the new address, under a
  new Resend key.
- **Handed over by a library.** The receipt and expense libraries keep their own databases, so
  they cannot write in the outbox's transaction. Each owes its email in its own transaction and
  then hands it to the host binding (`OutcomeMail.post`, `ReceiptReplies.post`), which calls
  `postKeyed` with a key the library fixes per email and recipient. A hand-over that fails is a
  stuck notice on the Problems list until a person retries it; a repeat under the same key writes
  nothing new.
  A row can carry message headers, such as the `Auto-Submitted` and `Message-ID` of a reply to a
  mailed receipt.
- **One automatic retry for a network failure.** A first send that the provider could not be
  reached for, rate-limited, answered with a 5xx, or left unanswered for 15 minutes waits for
  one automatic retry, and is not on the Problems list meanwhile. Every cron run ends by sending
  the retries that are due, first waiting out the one-minute pause of a failure from that run, so
  an email that failed during a run is retried in the same run. The retry goes under the same key
  and only within 23 hours 45 minutes of the first send, so the provider still recognises the key
  and a delivered first try is not sent twice.
  `autoRetryBy` on the row records that deadline and is cleared when the retry is claimed, so the
  retry happens once and survives a restart. A permanent refusal (a 4xx, a flagged address, a key
  reused with a different body) and an email to an unset list get no retry. A corrected address
  reaches an email that waits for its retry, so the retry goes to the new address.
- **Then stuck until a person acts.** A send that failed otherwise, a retry that failed too, a
  retry the window closed on, and an email to a role list that is unset are stuck items on the
  System Status Problems list, with what the email is and why it is stuck. Retry resends the
  stored copy; Dismiss takes it off. Once the email is over a day old, the provider no longer
  recognises its key, so the item warns that Retry may deliver a second copy. Retry still sends
  it. A person's Retry gets no automatic retry after it.
- **The nightly job** marks unanswered sends unconfirmed, sends the automatic retries that are
  due, then sends rows no after-commit send took. It sends the retries due from its own sends
  before the daily Problems email, so a retry that fails tonight is on tonight's email.

Courtesy emails still go through `sendTemplated`.

## The one door

App code may not call `sendEmail` directly. `email-templates/__tests__/sendDoor.test.ts` scans
`checkin-app/src` and fails on any `sendEmail(` call or import outside `lib/email.ts` and
`lib/email-templates/send.ts`, and on any `deliverEmail` call or import outside the transport
(`lib/emailTransport.ts`), `lib/email.ts` and the outbox. A new email therefore needs a registry
entry.

## Where the Board edits it

- **Settings → Email Templates** (`settings/templates`) lists every key, edits its subject and
  body, previews it with the key's sample values, and can send a test to the editor.
- **Settings → Email** edits the three scholarship acknowledgement emails, and **Settings →
  Outreach** edits the two renewal outreach emails. Both read and write the same
  `EmailTemplate` rows as the templates tab.
