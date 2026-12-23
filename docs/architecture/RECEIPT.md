# Receipt package

`packages/receipt` (`@checkin/receipt`) takes a receipt in by upload, mail or
import, reads it with OCR when nobody typed the details, holds it for a person
when something looks wrong, and hands each finalized receipt to the rest of the
purchasing pipeline. It runs in the checkin process against its own database,
`RECEIPT_DATABASE_URL`. Its files live in a private S3 bucket per environment,
described in [File storage](#file-storage).

This file describes the shape of the code.

---

## How the host wires it in

The library never imports checkin or a sibling library. `src/contract.ts` declares
one port per crossing, and `checkin-app/src/lib/receipt/configure.ts` binds them
once at server boot, touching no database and no network. A port left unbound
falls back to an inert adapter in `src/runtime.ts`. An inert outbound port throws,
so work waits for a retry and nothing pretends to have been delivered.

| Port | Bound in checkin to | Unbound behaviour |
|---|---|---|
| `auth` | the session's `Person`; `null` for a refused session or one naming no live person | required |
| `org` | the host's org | required |
| `receiptSink` | `ingestReceipt` in `@checkin/workflow-mapping` | throws; the receipt waits unpushed |
| `donorSink` | `recordInKindDonor`, `withdrawInKind` in `@checkin/bulk-donation` | throws; `donorSync` stays `pending` |
| `reimbursementStatus`, `submitterConfirmations` | `@checkin/expense` | every receipt reads not yet paid; nothing awaits confirmation |
| `purchaseOutcomes` | a join of receiving, expense and donations | nothing known downstream |
| `households`, `people`, `reimbursees` | checkin's `Person` and household data | no households; every mailed file is held; nobody to name as reimbursee |
| `ocr` | `fixtureOcr` under `CHECKIN_ENV=local`, else `createAnthropicOcr` | every reading fails with "OCR is not configured" |
| `mailbox` | a Gmail reader, on the conditions under [Mail](#mail) | mail intake reports `unbound` and does nothing |
| `replies` | checkin's outgoing mail | acknowledgements wait unsent |
| `alerts` | checkin's finance alert address | logged only |
| `fileStore` | see [File storage](#file-storage) | every file read and write throws |

## Intake paths

Upload and mail call `insertReceipt` in `src/lib/insert.ts`, and import calls
`insertReceiptsTogether`. Both write each row through `insertInto`, so a change to
how a row is written reaches all three paths, and a change to `insertReceipt` alone,
such as its limit pre-check, does not reach import.

- **Upload** (`POST /api/receipts/upload`). With details, the receipt starts at
  `uploaded` and the pipeline runs. With a file alone, it starts at `ocr_queued`,
  the request answers at once, and the reading runs after the answer. See
  [OCR](#ocr). With a note's reason and no file, it files a
  [signed note](#signed-notes). A file and a note together are refused.
- **Mail.** Each file a message yields enters at `ocr_queued` as an auto upload by
  its verified sender, or waits in the mail queue. See [Mail](#mail).
- **Import** (`POST /api/receipts/import`, finance only). At most 50 receipts per
  call, in one transaction: a bad row refuses the whole batch. A re-run skips rows
  already loaded, by the unique `(orgId, importSourceId)`. A receipt with a
  QuickBooks link skips the submitter step and the age check, and goes downstream
  marked `backfill`.
  The operator scripts that prepare these batches from an old mailbox are in
  `packages/receipt/scripts/`; `docs/ops/receipt-backfill.md` is their runbook.

**File checks** (`src/lib/file-type.ts`). A file may be at most 10 MB (11 MB for
the whole upload request), and a receipt at most 200 lines. The file's type is one
of JPEG, PNG, GIF, WebP, PDF or `text/plain`, and its content must match: magic
bytes for the first five, valid UTF-8 with no NUL byte for text. The stored bytes
are the bytes received.

**Daily limits** (`src/lib/limits.ts`) run over a rolling 24 hours.

| Limit | Value |
|---|---|
| Uploads per person, by hand or assigned by finance | 30 |
| Mailed receipts per person | 5 |
| Mailed receipts for a program lead or Board member | 25 |
| Stored bytes per person | 100 MB |
| Stored bytes for the org | 500 MB |
| OCR calls per person, counted from audit rows | 50 |

## Signed notes

A signed note stands in for a receipt that was lost or never given. It is a receipt
with a `noteReason` and no file, and everything after its signature treats it as any
other receipt. The app doesn't write the note out as a text file: stored files are
write-once, so the file would be wrong after the first correction.

- **Who may start one.** Whoever may upload a receipt, with "I don't have a receipt" on
  the upload page. A note can't be mailed in. No proof of payment is asked for; an
  approver who doubts a note can ask for it before signing.
- **What it stores.** `noteReason` and `notePaymentType` on `receipt_details`; a
  `CHECK` keeps both set or both null. `fileKey` is null, `mimeType` is empty and
  `fileHash` is the hash of the receipt's own id, which matches no other file. A card
  charge is always `org_card`; a reimbursement is cash, check, the purchaser's own
  card, or other. A note needs typed details and can't be a gift of goods. The payment
  type stays here; the reason goes to expense as `noteInLieuReason`.
- **Who signs.** Only the purchaser: the person reimbursed, or the uploader on a card
  charge. A Board member can't confirm it for someone with no account, before or after
  the expense exists, and isn't shown it. The note waits until that person signs in, so
  a purchaser who won't sign in can't use one. The purchaser signs an uploader's note on
  the receipt's own page (`/receipts/[id]`), and one someone else typed on "Receipts to
  confirm".
- **Where it shows.** `components/Note.tsx` shows the note's text wherever a receipt shows
  its file: the receipt page and the duplicate comparison. A note has no file to fetch,
  and its file route answers 404.
- **What signing is.** The confirmation step, `submitterConfirm` or
  `confirmAsReimbursee`, sent with the text the signer read. `noteText` in
  `src/lib/note.ts` words that text for both the page and the server. The server builds
  it again under the edit lock and answers 409 when the two differ, so nobody signs a
  note that changed while they read it. The confirmation's audit row keeps the text. A
  confirmation given again once the expense exists takes the same check.
- **What clears it.** Any change to the store, date, amounts, lines, payment type,
  reason or person reimbursed, by anyone, the purchaser included. The clearing is
  audited, and the note goes back to `submitter_review` to be signed again. A receipt's
  own confirmation is looser: its confirmer's own edits keep it, and so does a changed
  store.

Accepted limits:

- A receipt that turns up before the note is finalized replaces it: the person discards
  the note and uploads the receipt. After that it can't be attached. The note stands, and
  finance corrects QuickBooks by hand if the amount differs.
- A note written from memory can get the store or date wrong, and the duplicate check then
  finds no match. The purchaser signs that they haven't submitted the purchase another
  way, and finance signs every note.
- A paper note uploaded as a file looks like any receipt. Finance rejects it and asks for
  a signed note.

## Duplicates

A duplicate is stored and flagged, because `(orgId, fileHash)` on `Receipt` is a
plain index and never refuses an insert. `insertInto` takes a transaction-scoped
advisory lock on the org and file hash, so a second concurrent upload of one file
always sees the first, and records the earliest receipt with that hash as its
suspect.

The pipeline then decides from `checkDuplicate`, which reads the receipt's group
in `src/lib/duplicateGroup.ts`. Two receipts match on the same file hash, or on the
same retailer with the same date and total, the same order number, or the same
receipt number; retailers and numbers compare after folding case and whitespace.
Groups are transitive. A pair a person marked as different purchases stops
matching, and so does a mailed body discarded as a copy of its own message's
attachment.

## OCR

Taking a receipt in and reading it are separate steps. A receipt nobody typed
details for is saved at `ocr_queued`, with `ocrQueuedAt`, and no request waits for
its reading.

**Readers.** Four things read a queued receipt, all through `readQueued` in
`src/services/receiptService.ts`:

| Reader | When | Cap |
|---|---|---|
| The upload's background read (`readInBackground`) | started as the upload answers, in the process that took it | that one receipt |
| "Read it again" | moves `ocr_failed` back to `ocr_queued`, answers, then reads in the background the same way | that one receipt |
| Finance's "Read this one" | on a queued receipt, reads it in the background the same way, even with reading switched off | that one receipt |
| Finance assigning a held mail item, or releasing a deferred one (`src/services/mailQueueService.ts`) | reads the new receipt in the background the same way | that one receipt |
| The drain (`drainOcrQueue` in `src/services/ocrDrain.ts`) | after the daily mail run and after finance's catch-up, under the mail lease | 20 readings, one at a time, oldest `ocrQueuedAt` first, within 10 minutes; an uploader out of allowance is passed over |

The background read is not awaited and holds no lease. A process that dies before
it claims the receipt leaves it at `ocr_queued` for the next daily drain; one that
dies after leaves it in `auto_upload` for the interrupted-OCR sweep. A replayed
email's receipts get no background read: they wait at `ocr_queued` for the next
daily drain.

**Claim.** A reader claims a receipt with a compare-and-set from `ocr_queued` to
`auto_upload` that stamps `ocrStartedAt`, and only the claimer reads it, so the
background read and the drain never read one receipt twice. The result is written
only while the receipt is still `auto_upload`.

**Allowance.** The claim charges the uploader's daily reading allowance, for uploads
and mail alike, and saving an upload charges nothing. The allowance delays a reading
but never changes its result. A receipt over it goes back to `ocr_queued`, unread and
charged nothing, audited as `ocr_delayed`, with the note "Will be read automatically
tomorrow". It keeps its `ocrQueuedAt`, so a later drain reads it first once the
allowance has room. A drain that meets an uploader out of allowance puts back that one
receipt and passes over the rest of theirs until it ends; they count against neither
its cap nor anyone else's turn. Finance or the Board can reset the allowance, and the
next drain, or finance's catch-up, then reads the receipt. While it waits the
submitter may type details into it; the reading keeps every field and line they
typed and fills in the rest.

**Switched off.** With automatic reading switched off, a receipt stays at
`ocr_queued` with the note "Automatic reading is paused; this will be read when it
is turned back on", and the drain reads nothing. Once reading is back on, the next
drain reads them as usual. Typed details survive that reading the same way.
"Read it again" on a receipt in `ocr_failed` answers 503 while reading is off.
Finance's "Read this one" on a queued receipt (`retryOcr` with finance access, on
the same route) reads that one receipt now despite the switch, charged to its
uploader's allowance, and audited as `ocr_read_one`; it starts no drain. Receipts
that landed in `ocr_failed` while reading was off before this rule stay there.

**The page.** While a receipt is `ocr_queued` or `auto_upload`, its page shows
"Saved. Waiting to be read." or "Saved. Reading it now." and reloads it every 3
seconds for 3 minutes (`src/components/ReadingNotice.tsx`). Then it stops and says
"Still reading. This page updates when you reload it." The upload form never waits
on a reading.

**The call.** `createAnthropicOcr` in `src/lib/ocr.ts` calls the Anthropic API from
the app process: no Lambda.

| Setting | Value |
|---|---|
| Model | `claude-opus-5-5`, with `output_config.effort` `medium` |
| Output | structured outputs: `output_config.format` with `EXTRACT_SCHEMA` |
| Refusals | server-side fallback beta, `fallbacks: "default"`; a final `stop_reason: "refusal"` is a failure |
| Client | 120 s timeout, 2 SDK retries; the app adds no retry of its own |
| File | bytes in the request, base64 except text; the API never fetches a URL |
| Total | `receiptTotalText` wins over the number, because a model can drop the decimal from a JSON number and still copy the printed string |

Everything that comes back is treated as untrusted. `OcrDataSchema` bounds each
field, and it holds only the receipt's own details, so a reading cannot set the
reimbursee, the vendor or `needsReimbursement`.

`applyOcr` in `src/services/receiptService.ts` writes a good reading's details and
lines in one transaction with the move to `uploaded`. Any failure moves the receipt
to `ocr_failed` with the reason in `validationNotes` and writes nothing from the
reading. A reading with lines but no retailer, date or total counts as good; the
pipeline sends it to `submitter_review` to be filled in.

From `ocr_failed` a person can type the details and resubmit, retry the reading,
discard the receipt or reject it. At `ocr_queued` a person can type details too; saving them
leaves the receipt queued for its reading. A good reading keeps every field and line a
person typed (`handEdited`) and fills in the rest; the page asks before "Read it again",
since unsaved changes are lost, and `editsSinceReading` in `src/lib/submitterCorrections.ts` counts
only the field edits after the latest `ocr_complete` audit row as corrections. A receipt whose
reading died mid-call stays in `auto_upload` until the daily sweep moves it to
`ocr_failed`, once its reading started more than ten minutes ago. Nothing sweeps
`ocr_queued`: the drain reads it.

**Secret and selection.** The only secret OCR uses is `ANTHROPIC_API_KEY`, read from
the environment in `configure.ts`. The adapter follows `CHECKIN_ENV`,
never whether a key is set: `local` binds the fixture, and anything else binds the
real client, which fails every reading with "OCR is not configured" when the key
is missing. Manual entry keeps working either way. Whether a given environment has
the key is set in the infra repo and cannot be read from this one.

## State machine

`src/workflows/receipt.machine.ts` is the source of truth: the receipt machine on
`@checkin/lifecycle`'s engine, whose `apply` makes every move, scoped to the
receipt's organisation. Its diagram is generated into
`docs/generated/lifecycle/receipt.md`. The engine's `create` makes every receipt, in
`uploaded` or `ocr_queued`. The receipt client (`src/db`) is sealed: no model write
outside the engine can set `stage`, the enum column that holds the state, and a scan
test refuses raw SQL that writes it. The text column `state` is unused and hidden from
the client until its drop.
`RUN_PIPELINE` is a router (`receipt.routing.ts`, guards in
`receipt.guards.ts`): from `uploaded` or `flow_error` it picks the event of the
first match:

1. retailer, date or total missing: `submitter_review`
2. a duplicate: `duplicate_flagged`
3. no lines, or lines that do not balance: `validation_failed`
4. mailed, read by OCR, claiming reimbursement, or a signed note, and not yet reviewed: `submitter_review`
5. needing finance review and not approved: `financial_review`
6. otherwise: `receipt_finalized`

Each stop returns to `uploaded` when resolved, and the pipeline runs again.
Reading comes before the chain:

```
ocr_queued ──startOcr──▶ auto_upload ──ocrSucceeded──▶ uploaded ─▶ (the chain above)
    │                         ├───────ocrFailed──────▶ ocr_failed   (a failed reading, file missing)
    │                         ├───────ocrInterrupted─▶ ocr_failed   (the sweep: the reading's process died)
    │                         └───────delayOcr───────▶ ocr_queued   (allowance used up)
    ├──discard──▶ discarded
    └──reject───▶ rejected
ocr_failed ──retryOcr──▶ ocr_queued
```

`ocr_queued` is labelled "Waiting to be read" and `auto_upload` is a reading in
progress. The submitter may discard a receipt in either, and finance may reject it. `flow_error` catches a
pipeline that threw (`failFlow`) or never ran (`uploadStalled`, the sweep), and finance can restart it. `receipt_finalized`,
`discarded` and `rejected` are terminal.

## Mail

A mail run (`startMailRun` in `src/services/mailIntake.ts`) reads one Gmail
mailbox with a read-only token. The app never labels, moves or deletes mail. It reads only what
changed since the last run, from Gmail's change history (`users.history.list`), and
falls back to a 30-day listing when it has no place in that history.

**Binding.** `receiptMailbox()` in `configure.ts` binds the reader only on
`CHECKIN_ENV` `prod`, `dev` or `stg` with both `GMAIL_REFRESHER_FN` and
`RECEIPT_MAILBOX_ADDRESS` set. Off prod it also needs `RECEIPT_PROD_MAILBOX_ADDRESS`
set to a different mailbox. The access token comes from an Infra-owned refresher
Lambda, which alone holds the refresh token; an answer naming another mailbox is
refused.

A mail run captures first and reads later. It runs as a step of the daily
`reconcile-shopify` request, or as finance's catch-up, and in this order:

1. Retry deferred items, oldest first (see the table below).
2. **Retry the at-risk ledger.** Fetch each message in `ReceiptMailAtRisk`, oldest
   first, under the capture budgets. A captured one leaves the ledger.
3. **Read the history** after the mailbox's checkpoint, and capture each message it
   brings in that the ledger doesn't hold. With no checkpoint, or an expired one, run
   the windowed sweep instead. Both are described below.
4. **Process** each captured message with no `processedAt` and still inside its
   retention, oldest received first, from its stored copy.
5. Send the ageing alert, the acknowledgements owed and the held-ceiling (pause) alert, then
   record the backlog and raise the intake alerts.

**Capture** fetches a message with Gmail's `format=raw`, the whole RFC 822 message
with Gmail's own `Authentication-Results` on top, writes it to the file store, then
inserts its `ReceiptMailMessage` row. A failed capture leaves the message in
`ReceiptMailAtRisk`. The ledger already holds a message that is captured, waiting in
`ReceiptMailAtRisk`, or shown finished by `ReceiptMailItem` from before capture
existed (a ledger row, none of them deferred). Such a message is never fetched again.

**The checkpoint.** `ReceiptMailCheckpoint` stores one Gmail history ID per org and
mailbox address, so pointing an environment at another mailbox starts afresh.
Gmail sends history IDs as decimal strings of unsigned 64-bit numbers, and the code
compares them as `BigInt`. The checkpoint is written only under the mail lease, and
every write is a compare-and-set on the ID the run last read or wrote. A run whose
write is refused stops reading.

**Reading the history.** `users.history.list` from the checkpoint returns the
records after it, oldest first, in pages of up to 500. The reader keeps the messages a
record added, or took `SPAM` or `TRASH` off, and drops any carrying `SENT`, `DRAFT`,
`SPAM` or `TRASH`. That matches the sweep's query; mail a filter archives on arrival
still counts, and mail moved out of Spam or Trash counts as arriving. For each record:

- the checkpoint moves past it only once each of its messages has a committed ledger
  row: captured, already held, or at risk after a failed capture;
- a run out of time, or past the 100 MB raw budget, stops before the next record with
  a message to fetch, and keeps its place; the next run resumes there, and the ledger
  skips anything taken from a record read twice;
- only a run that reads every page moves the checkpoint to the mailbox's current
  history ID, from the last page.

A failed history read leaves the checkpoint where it was and fails the run. Listing
pages fetches no mail, so it runs inside the end-of-run time: a run whose capture budget
is already spent still reads the history and counts its backlog.

**The windowed sweep.** A first run (no checkpoint for this mailbox) and a run whose
checkpoint Gmail no longer keeps (404, or 400 naming the start ID) both sweep:

1. Read the mailbox's current history ID (`users.getProfile`) as `H`, before listing,
   so mail arriving during the sweep is read from the history next run.
2. List `newer_than:30d -in:sent -in:drafts`, and capture each message the ledger
   doesn't hold, oldest first. Messages not reached go to `ReceiptMailAtRisk`, dated
   by the oldest of them.
3. Set the checkpoint to `H`.

A first run logs that the checkpoint was started from a 30-day sweep and raises
nothing. An expired history raises `history_expired`. A failed listing leaves the
checkpoint as it was and fails the run, and the next run sweeps again. Gmail keeps
history for about a week, so a cron outage up to then resumes from the history, and
one up to 30 days loses no mail through the sweep.

**Retries.** History reports each message once, so a message is retried from the
ledger, never by reading the history again:

| Waiting in | Why | Retried by |
|---|---|---|
| `ReceiptMailAtRisk` | Capture failed, or the sweep didn't reach it | Step 2 |
| `ReceiptMailMessage` with no `processedAt` | Processing failed or was put off by a cap | Step 4 |
| `ReceiptMailItem` with status `deferred` | Sender over their daily limit | Step 1 |

An at-risk row is retried until it has been alerted and either Gmail answers 404 for
the message or it is older than the 30-day window; the row is then deleted. Before the
alert a row's date may be only the oldest unread message's, so it is not trusted to
give up. The alert re-dates each row from its message; a row it can't re-date is
stamped with an unknown age and retried until 30 days after it was stored. A message
Gmail no longer has when a run first fetches it was deleted, so it never enters the
retry ledger.

**Backlog.** At the end of a run the backlog is the history left unread after the
checkpoint plus the at-risk rows still being retried. A run that stopped early reads
the rest of the history without fetching, inside its end-of-run time, and counts the
messages the ledger doesn't hold; if that time runs out, the count is a lower bound
(`backlogExact` false). A run that drained the history counts no history. The
checkpoint row keeps the backlog and the last known figure before it
(`priorBacklog`); a run that couldn't read the history writes null and leaves the
figure before it in place, so the streak resumes from the next real reading. The run summary's `unread` includes the backlog, so "more waiting" and
finance's catch-up button follow it.

Processing reads no receipt. `parseRawMail` in `src/lib/rawMail.ts` parses the raw
copy with postal-mime into the `MailMessage` shape the sender check and part
selection read, and a submitter's file becomes a receipt at `ocr_queued`. The drain
reads it after the run. A message is one unit, so capacity and timing delay its
outcome but never change it. Its body waits at `uploaded`, with no checks run, until
every other file of the message has data: an OCR reading, or details a person typed
in. A file held or deferred, or one whose reading failed for any reason, keeps it
waiting until someone reads it again or types its details; a file discarded,
refused or rejected stops counting. The body is then decided once: discarded when its
reading repeats another receipt's total and date, otherwise its checks run. A body
that is its message's only file is decided at once. The rule is `messageFiles` in
`src/lib/mailLedger.ts`; `settleMessage` in `src/services/receiptService.ts` applies
it after every reading, typed-in resubmission, discard or rejection of a mailed
receipt, and after finance or the retention sweep discards a held mail item. Bodies
are settled before an attachment's own checks, and the duplicate check does not meet
a body still waiting from the other files of its message, so an attachment is never
flagged against its own body before that body is decided. A waiting body is not
stuck: the stuck-upload sweep passes it by. A message processed without error gets `processedAt`.
One whose files were put off by a cap keeps it unset, and a failed one keeps its
kind and a short reason in `processError`; the next run processes either again,
from the stored copy. The ledger's unique `(gmailMessageId, attachmentHash)` makes
that free: it creates only what is missing. Once captured, a message no longer
depends on Gmail.

**Replay.** `processCapturedMessage(id)` runs step 4 for one captured message from
its stored copy. It is the same code the run uses, so a replay creates only what is
missing. Each replay writes a `mail_replayed` audit row naming who asked, before it
runs, and has 30 seconds in all. Its receipts are not read in the
background: they wait at `ocr_queued` for the next daily drain. Replay is finance's
work:

- `GET /api/receipts/mail-messages` lists the captured emails not yet processed, to
  finance only, as `ReceiptMailMessageView`: id, received and captured times, whether
  the stored copy has expired and when it expires (`expiresAt`), and the last
  processing error. Never the key or any email content.
- `POST /api/receipts/mail-messages/[id]/replay` admits finance only, and no
  sysadmin. The answer is the outcome alone, never the email, its key or its headers.
- Retry on a stuck "mail message" item on the Problems list is the Board's only, and
  no sysadmin's (`checkin-app/src/lib/problemsRetryRoles.ts`).

Neither shows or downloads the email.

**Files in a message**, in reading order: each attachment of an accepted type, each
inline part of an accepted non-text type at 5 KB or more, then the body stored as
text. The body is measured as its visible text with trailer lines (`-- `, "Sent from
my …") deleted, never cut below them. Under 100 bytes it is skipped. Otherwise it is
read when it holds an amount (`$` before a digit, or a number with two decimals). A
long body with no amount is skipped beside any other file, accepted or refused. Alone,
from a resolved sender, it gets a "no amount" notice. On a side copy (the mailbox only
in `Cc`, or a reply to one of its notices), finance instead holds a note of it and no
reply is sent. Automated mail (an auto-reply, bounce or list mail) gets no notice: the
body is kept as the sender's receipt, or dropped when it is a side copy. From anyone
else, the body is held. A
message attached whole is never opened, only counted. Finance's ignore list, which finance adds to from
a discarded or rejected receipt, skips a file by exact hash, and upload never consults that list.

**Sender.** The address counts only when the message has one `From` with one
address, and the topmost `Authentication-Results`, written by `mx.google.com`,
shows a DMARC pass for that domain and a DKIM pass signed by exactly that domain.
`submitterByEmail` then has to resolve it to one person allowed to submit.

**Where a file goes.**

| Case | Result |
|---|---|
| Resolved sender, within limits | a receipt, at `ocr_queued`, with its ledger row in the same insert |
| Resolved sender, over their daily limit | `deferred`: stored, retried first on later runs, and finance may release it early |
| Resolved sender with their waiting cap reached | `refused` for good, reason `sender_cap`; the sender's notice says how many of their receipts wait |
| Anyone else | `held`, with a reason, until finance assigns or discards it |
| Anyone else, file refused | `held` with no file, naming the file and why, until finance discards it |

**Replies.** No email about a mailed message goes out until the message is settled:
none of its files is held or deferred, and its stored copy is processed. Then a sender
whose DMARC passed, on mail a person wrote, gets one email naming the receipts and, for
a resolved sender, every refused file; a refusal never goes alone. A message whose stored
copy expires before a pass reads all its files is settled too, and the sender's email
then adds one fixed line saying some attachments weren't processed and finance has been
notified (the Problems list keeps the message), with no call to resend. A message never
processed at all gets no reply: its sender was never read. Each other person
credited with a receipt from the message gets one email listing theirs, whatever the
sender's check said; a sender who is credited gets only the sender's email. A refusal
can wait while finance decides a held file, at most until the 90-day auto-discard.
Each copy has one fixed outbox key, and each credited person's copy is stamped on its
own, so a failed hand-over is retried alone and a repeat writes nothing.

**Per-run budgets.** The volume is about 500 receipts a year, so one lease and one
daily run cover mail.

| Budget | Daily run | Catch-up |
|---|---|---|
| New receipts | 10 | 50 |
| Capture and processing time | 30 s, inside the scheduler's 60-second wait for the whole request | 10 minutes, after its request has answered |
| Raw mail captured | 100 MB | 100 MB |
| A capture in flight when the budget ends | 10 s more to finish | the same |
| End-of-run calls (dating unread mail, alerts, acknowledgements, counting the backlog) | 15 s after the capture budget | the same |
| Files charged to held mail | 50 files or 50 MB | the same |
| Held and deferred items stored in total, across runs | 500; past it intake pauses storing (see below) | the same |

**Per-sender cap.** A resolved sender may have `mailWaitingPerSender` (50, in
`ReceiptLimits`) of their own items waiting: their deferred files, and their mailed
receipts still being read or waiting on them (`ocr_queued`, `auto_upload`, `uploaded`,
`ocr_failed`, `validation_failed`, `submitter_review`). Held items and receipts in
finance review never count, so finance's pace never refuses anyone, and neither do
other senders' items. At the cap, the sender's next file is refused with reason
`sender_cap`. The first such refusal of an episode alerts finance with the sender's
address and count (`finance.receiptMailSenderCap`); an episode ends when a file from
that sender is taken again. With a median of no mailed receipts a day, reaching the cap
is the abuse signal. There is no sender block: finance can only follow up with the
person. Receipts count per person, but deferred files and alert episodes count per
address, so a person with a finance-approved mail alias has a separate deferred count
and a separate alert for each address.

**Held-ceiling pause.** At 500 held and deferred items, a file that would be stored
(held, or deferred over a daily limit) is not stored and its message stays unprocessed,
to be read again on a later run. Nothing is refused, and no sender is told anything.
Receipts from senders within their limits are still made. Each run that puts a file off
this way alerts finance and the sysadmins (`finance.receiptMailCeiling`). Capture
continues during a pause, so paused mail is safe from the 30-day reading window; what
bounds a pause is the raw copy's retention (90 days in prod, 30 in dev and staging),
after which an unprocessed message expires. Once the count is under the ceiling, the
next run reads the waiting messages from their copies, and the ledger skips any file
already taken, so the result is the one a run without the pause would have made.

**Lease.** One mail lease per org covers a run from the start of capture to the end
of its drain, so the cron and a catch-up never overlap. Its length is the capture
budget, the drain's 10 minutes and 10 minutes of slack: 20½ minutes for the daily
run and 30 for a catch-up, and a crashed run blocks the next until it expires. Each
outside call races a deadline taken from it: processing's calls end with the capture
budget, and the drain's 10 minutes after the drain starts, both at least 3 minutes
before the lease ends. A capture started inside the budget has 10 more seconds to
finish, so a budget that runs out mid-capture is a clean stop; a fetch or store still
unanswered after that counts as hung and fails the run. The daily request answers once capture and processing are
done, with their counts. The drain runs on after the answer and leaves its counts in
the lease's last-run summary, which the mail page shows, `crashed` for a drain that
crashed. With no mailbox bound, the daily step still runs the drain under the lease.

**Alerts.** Finance gets one ageing alert once an at-risk message is more than 20
days old, 10 days before it leaves the 30-day window, or its age is unknown. Three conditions show on
the System Status Problems list and in the daily problems email:

| Alert | Trigger | Clears |
|---|---|---|
| Failed run | The mail step returns `listing_failed`: the history or the sweep's listing couldn't be read, or an outside call passed its deadline. The cron result counts it as a failure | When a later daily run succeeds |
| History expired | A run swept because the checkpoint had expired; the line dates the expired checkpoint | When a person dismisses it |
| Backlog growing | Two runs in a row each ended with a higher backlog than the run before: 50 → 80 → 120 raises it on the run ending at 120; 0 → 300 → 203 never does | When a person dismisses it, even once the backlog is back to 0 |

The two intake alerts are rows of `ReceiptMailIntakeAlert`, at most one undismissed
row per kind (a partial unique index). Raising a kind again refreshes its
`lastSeenAt` and counts; after a dismissal, the next trigger adds a new row.
`stuckItems()` lists them as dismiss-only items.

## Daily steps

There are no schedules of the library's own and nothing runs at boot. Six steps
run inside the host's existing daily `/api/cron/reconcile-shopify`, in this order,
each in its own `try/catch` and each returning counts only. None retries a failed step:

| Step | Moves | Cap per run |
|---|---|---|
| `sweepInterruptedOcr` | `auto_upload` older than ten minutes to `ocr_failed` | 50 |
| `sweepStuckUploaded` | `uploaded` idle for over an hour to `flow_error` | 50 |
| `takeInMailbox` | captures and processes the mailbox, and answers once that is done; the reading drain (`drainOcrQueue`) then reads `ocr_queued` receipts under the mail lease after the request answers, with or without a mailbox bound | see [Mail](#mail) and [OCR](#ocr) |
| `sweepOutcomeNotices` | hands the outcome emails still owed to a receipt's uploader and the person reimbursed to checkin's email outbox, oldest first. A failed send is the outbox's stuck item; the sweep never resends one. A hand-over that fails leaves the notice stuck on the Problems list (`outcome email`, with Retry) and counts toward the run's failures; the sweep never hands a stuck notice over again | 50 |
| `discardUnclaimedHeldMail` | a `held` mail item 90 days after it was held to `discarded`, audited as a finance discard is, with no actor; deletes its object. The original email stays in the org mailbox | 50 |
| `sweepExpiredFiles` | deletes a receipt's object once its retention has ended and clears `file_key`; clears a discarded mail item's `file_key` 30 days after the discard, once its restore window has closed. Each is audited | 50 of each |

Finance is warned 10 days ahead (`MAIL_WARNING_MS`, beside
`HELD_MAIL_DISCARD_AFTER_MS` in `src/lib/mailWarnings.ts`). The incoming receipt queue's nav
tab carries a red pill counting the held items due for discard within the window
(`countHeldMailDueForDiscard`, the `heldMailDiscardSoon` nav count, FINANCE only). The queue
page lists them at the top, soonest first, with each one's sender, arrival and discard date,
and each held item's card shows its discard date. No email is sent. The discard itself does
not wait for the warning: an item held 90 days is discarded whether or not anyone saw it.

## Stuck receipts

After input, a receipt that fails a step is stuck in it: `flow_error`, or finalized with
`pushedAt` null. `firstFailedAt` keeps when the step first failed, and `lastError` the latest
failure's error; a step that succeeds clears both. A finalized receipt with `pushedAt` null
counts as stuck by its state alone once `PUSH_GRACE_MS` (ten minutes) has passed since its
finalize, so a push that crashed or could not record its failure is still found. A failure that
cannot be recorded is logged with the receipt id. `stuckItems()` lists stuck receipts for the
Problems list with no error text, timed by `firstFailedAt`, or failing that by the finalize. `retryStuckItem({ id, step })`
runs the step once ("flow" or "push to mapping"), and nothing retries by itself. A receipt outside
`flow_error` and finalize whose donor sync failed and is still pending (a discarded in-kind receipt
whose withdrawal failed, say) is listed as step "donor sync"; its Retry sends the receipt's current
in-kind state once, under its `donorSyncSeq`. It answers 404
for a receipt not stuck in that step and 409 when the receipt is still stuck afterwards. Finance sees
`lastError` on the receipt's own page.

`stuckItems()` also lists each outcome email whose hand-over to the email outbox failed, as
step "outcome email", timed by the notice's `firstFailedAt` and linking to the receipt's page.
The failure's text is kept in `failureReason`. `retryStuckItem` runs step "outcome email" by
handing the notice's copies over once; their fixed outbox keys make a repeat safe. It answers
404 for a notice not stuck, 503 when outcome emails are not set up, and 409 when the hand-over
fails again, leaving the notice stuck.

`stuckItems()` also lists each captured email still unprocessed more than 25 hours after
capture (`WAITING_NOTICE_MS`), so the next daily run failed it too, as step "mail message",
timed from capture and linking to the mail page. Its Retry replays the email, is the Board's
only (see [Mail](#mail)), and answers 409 when the email is still not processed afterwards.
A captured email whose stored copy expires before it is processed stays listed, marked
`expired` and shown as "expired, can't be replayed", with Dismiss only; a Retry sent anyway
answers 409 with the expiry message. It is never dropped silently: it leaves the list when it
is processed or when a person dismisses it.

A stuck item on the Problems list, in any library, can be dismissed by whoever may retry it
(`mayRetry`: the Board any step, a sysadmin any step outside the Board-only ones), unless a person
settles it on its own page (`settledOnPage`: the QuickBooks steps, and an apply in `apply_failed`).
Such an item has no Dismiss, a dismissal sent anyway answers 409, and no earlier dismissal hides it.
`POST /api/system-status/problems/dismiss` records the dismissal in the app's
`ProblemDismissal` table against the item's `failedAt`, and the list leaves out an item
dismissed at its current `failedAt`. An item that succeeds and later fails again carries a new
`failedAt` and is listed again.

A failed reading leaves nothing stuck: the receipt waits in `ocr_failed` for its submitter. So
`problemNotices()` counts the `ocr_failed:<kind>` audit rows of the last day, and at
`READING_FAILURES_NOTICE_AT` (three) or more the Problems list carries one line,
"Receipt reading failed N times in the last day". A receipt waiting at `ocr_queued` is not
stuck either, and once any has waited more than 25 hours, so a daily drain has passed it by,
the Problems list carries one line, "N receipts waiting to be read, the oldest for D days".
A drain that crashed shows the same way the next day. While automatic reading is switched
off, receipts wait by design and that line is left out. Both lines reach the daily problems
email.

## Crossings

**S1, the push to workflow-mapping.** `pushReceipt` in `src/lib/receipt-flow.ts`
sends a `CompletedReceipt` from `@checkin/receipt-types` to `ingestReceipt`.

- The callee rejects any `orgId` other than the host's, and dedupes on `receiptId`:
  a replay answers `created: false`, even when the body differs, and counts as
  delivered. `submittedAt` is stamped fresh on each attempt, so bodies do differ.
- `submitterId` is the uploader's `Person.id`. `backfill` is true when the receipt
  has a QuickBooks link, which tells downstream not to post it again. `financeReview`
  is present only for an approved review.
- A push never throws to its caller. A failure leaves `pushedAt` null, a `push_failed`
  audit row with its kind in `valueBefore`, and the receipt stuck until a person sends
  it again (`push-to-inventory`, or Retry on the Problems list).
- A receipt whose `donorSync` is still `pending` is held back with a `push_deferred`
  audit row, so donations has the final in-kind state before the money side arrives.

**X13, in-kind donor to donations.** `src/lib/donor-sync.ts` sends either
`recordInKindDonor` or `withdrawInKind`, chosen from the receipt's current state.
Both are idempotent on `receiptId` and carry `donorSyncSeq`, so donations ignores a
call older than one it has seen. Donor names leave the library only here, never on
S1. `donorSync` is `none` for a receipt that was never in-kind, so a plain purchase
never sends a withdrawal. A failed send is a `donor_sync_failed` row with its kind in
`valueBefore`, and marks the receipt stuck. Its push waits on the donor, so sending the
receipt again sends the donor first.

**X12, reimbursement status.** `reimbursementStatus` asks expense, which reads
QuickBooks. The library stores no payment fact. A receipt missing from the answer
is not yet paid, and a failed read shows as "status unavailable".

## File storage

Every receipt but a signed note, and every held mail item, keeps its file in the store, under the row's
`file_key`. The `file_blob` column still exists, unread and unwritten, until its
drop.

**The buckets**, set up outside this repo. Each environment has its own private
bucket, and only that environment's app task role reads or writes it; no access key
is stored anywhere. Public access is blocked, objects are encrypted with an
AWS-managed key, and a file can be read only from inside the organization's AWS
network, through its S3 endpoint. Versioning is on and the task role cannot delete a
version, so an app delete only hides an object: prod keeps a deleted object for 30
days, the window in which an admin can restore a mistaken discard, and dev and
staging for 1 day. Dev and staging expire every object 30 days after it is written.
A deployed instance outside AWS, such as the self-hosted compose stack, has no
bucket and refuses receipt files.

**Built.**

- `ReceiptFileStore` in `contract.ts` has `put`, `get` and `delete`, and the library
  takes no AWS dependency. `checkin-app/src/lib/receipt/fileStore.ts` binds S3 on
  every deployed instance and a temp directory under `CHECKIN_ENV=local`. The S3 put
  is write-once (`If-None-Match: *`) and carries a SHA-256 checksum. The temp-directory
  store also refuses a second write, and refuses bytes that miss their SHA-256.
- `file_key` and `file_size` exist on `receipts` and `receipt_mail_items`, and
  `receipts.file_blob` is nullable.
- Every new file goes to the store. The object goes first and the row second, and
  a failed insert deletes the object. Keys are `receipts/<receiptId>` and
  `mail-items/<uuid>`, and say nothing about the file. A crash between the put and that
  delete leaves an object no row names; it is never served, and nothing sweeps it.
- `readStoredFile` reads by `file_key` only. A row with no key logs and reads as
  missing: the file route answers 404 and OCR lands in `ocr_failed`.
- Assigning or discarding a stored mail item deletes its object after the commit.
  A discarded item keeps its `fileKey`, to name the object for an admin restore; an
  assigned one clears it.
- Retention (`src/services/retention.ts`): an approved receipt's file is kept until
  7 years after its fiscal year's Form 990 deadline (the 15th day of the 5th month
  after the year ends; the year ends in the month the `FISCAL_YEAR_END_MONTH` env
  value names, June when unset, so November 15), dated by the receipt's date, else its approval; a rejected or
  discarded receipt's for 1 year after that decision; an undecided receipt's for
  good. The receipt row stays, and its file route answers 404.
- Daily byte limits sum `file_size`. The config-health page reports a deployed
  instance with no `RECEIPT_FILES_S3_BUCKET`, and such an instance refuses files
  with a 503 rather than falling back to the database.

**Captured mail.** Each captured email's raw copy is one object under
`mail-raw/<uuid>`, a key that says nothing about the message, written once with its
SHA-256 before its `ReceiptMailMessage` row (`orgId`, `gmailMessageId` unique per org,
`receivedAt`, `capturedAt`, `rawKey`, `rawSha256`, `rawSize`, `processedAt`,
`processError`). `rawKey` and `processError` are `pii`, the rest `internal`. The row
stays after the copy expires, so a message is never captured twice.

- **Retention**, by design: 90 days after capture in prod and 30 in dev and staging.
  The bucket's lifecycle rule expires the copies: a rule on `mail-raw/` in prod, and
  the rule that expires the whole bucket at 30 days in dev and staging. Both are set
  up outside this repo. The app holds the matching number, `rawMailRetentionDays`,
  bound in `configure.ts` from `CHECKIN_ENV`.
- **Warning before expiry.** A message still unprocessed for any reason (deferred, put
  off by a cap, or paused) whose copy expires within 10 days (`MAIL_WARNING_MS`) is
  counted for FINANCE by `countUnprocessedMailExpiringSoon`, leaving out one dismissed
  from the Problems list, and shown in the incoming receipt queue's red nav pill as "N
  mailed messages will expire unprocessed in the next 10 days". Expiry is unchanged. The
  queue page lists each unprocessed message's copy expiry, oldest capture first, marks an
  expired message and says the original is still in the org mailbox.
- **No delete.** The app never deletes raw mail, and the grant set up for it outside
  this repo gives put and get on `mail-raw/*`, never delete. A copy whose row failed to insert, or that lost a race
  to capture the same message, expires with the rest.
- Past retention, decided by `capturedAt` with no store call, the run skips the
  message and a replay answers "This email's stored copy expired N days after
  capture." Inside it, a missing copy is an error, recorded in `processError`.
- A raw copy is the whole email: other recipients, signatures, quoted threads, and
  mail that is no receipt. No route serves the raw copy, and no response or log carries its
  bytes, key or headers; errors record their kind and a short reason only. Files
  taken from it are stored as receipts or mail items with their own keys and
  lifetimes, and the copy expiring changes none of them.

**Not built.**

- Dropping the `file_blob` column, after re-pointing both file routes' registry
  entries from `fileBlob` to `fileKey`.

**Serving a file.** `GET /api/receipts/[id]/file` and
`GET /api/receipts/mail-items/[id]/file` are the only way a file's bytes leave, and
no presigned URL is issued: a presigned URL would bypass `fileHandler`'s headers,
the audit row per view and the per-row check at request time, and would need the
bucket reachable from outside the network. Both are `defineFileRoute` entries served by
`fileHandler`, and both registry entries still name `fileBlob` as the served field,
whichever store the bytes came from: the route loads them and passes them in under
that name.

| Who does it | What |
|---|---|
| `fileHandler` | authentication, admission, the per-row tier check (404 when it fails), the finance-view record of a marked file served to anyone but its owner, and the delivery headers |
| The library | the magic-byte check at intake, a `file_viewed` or `mail_file_viewed` audit row on each read, and loading the whole file into memory; nothing streams |

Images go `inline` under `Content-Security-Policy: sandbox`, PDFs `inline` without
it because Chrome's viewer refuses a sandboxed document, and text only as an
attachment. All of them carry `nosniff`. The receipt page shows text in a React text
node, so HTML source from a mailed body appears as visible tags.

`fileBlob` and `fileKey` are `pii` tier; `fileSize` and `fileHash` are `internal`.
List and mail-queue selects omit `fileBlob` and
`fileKey`. A missing object answers 404 on the file route and fails OCR into
`ocr_failed`.
