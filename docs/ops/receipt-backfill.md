# Receipt backfill

This runbook loads historical receipts, each already booked in QuickBooks, into
checkin. It turns an exported mailbox into import batches, checks them, and sends
them to the finance-only import route. Imported receipts go through the ordinary
pipeline marked `backfill`, and nothing is booked in QuickBooks again.

The four scripts live in `packages/receipt/scripts/`. They run by hand on the
operator's machine, read and write only a working folder, and reach checkin only
through the import route. None of them connects to a database.

## Who does what

| Who | Needs | Steps |
|---|---|---|
| Operator | The mailbox export; an Anthropic API key for the OCR batch; a checkout with `npm ci` done | 1–4 |
| QuickBooks reader | The QuickBooks consent token (see `packages/quickbooks/README.md`) | 3 |
| Finance | The FINANCE role in the app | 5–6 |

Keep the working folder outside the repository. It holds real receipts, and
nothing in it may be committed.

## 1. Split the mailbox

```bash
npx tsx packages/receipt/scripts/mbox-split.ts receipts.mbox --out work/mail
```

Writes one `.eml` per message, named by a hash of its Message-ID, so a message
seen in a second export is written once. Several mailboxes can share one `--out`.
`--dry-run` counts without writing; `--limit N` stops after N messages.

## 2. Prepare the files

```bash
npx tsx packages/receipt/scripts/prep-files.ts --mail work/mail --out work/prep
```

Pulls each receipt file out of each message: the text body, when it says more than
"see attached", and every attachment whose content is JPEG, PNG, GIF, WebP or PDF.
The type is read from the bytes, never the declared type. It skips images embedded
in a message's HTML (`--keep-inline` keeps them), parts over 10 MB, and anything
else the upload rules refuse. `work/prep/manifest.json` lists each file as a unit,
and each unit's id, its message's hash and its own content hash, becomes its
`importSourceId`, so a re-run never renames a file. It also lists every skipped part
with its reason.

When `repeated-images.json` appears, it lists images found in three or more
messages, usually logos. Copy the hashes worth dropping into a JSON array file and
run the step again with `--ignore-hashes <file>`.

## 3. Read the files and pull QuickBooks

```bash
ANTHROPIC_API_KEY=... npx tsx packages/receipt/scripts/ocr-batch.ts --prep work/prep --limit 5
```

Reads each unit with the receipt library's own OCR call, the one uploads use, and
saves each answer under `work/prep/ocr/`. Start with `--limit 5` and read what came
back before running the rest. A re-run skips units already read; `--force` reads
them again and `--only <unitId>` reads one. A failure of the account or the service
stops the run without saving that unit, so fix the cause and run again.

Set the key in the shell for the run. Never write it to a file in the repository.

Pull the QuickBooks transactions for the same period, as the QuickBooks package's
README describes:

```bash
npm run pull -w @checkin/quickbooks -- 2023-01-01 2023-12-31 work/qb.json
```

## 4. Match, and dry run

```bash
npx tsx packages/receipt/scripts/qb-match.ts --prep work/prep --qb work/qb.json
```

This step is the dry run. It ties each read receipt to the one QuickBooks
transaction at its total within 10 days of its date (`--max-days N` widens or
narrows that), and runs each row through the import route's own checks
(`checkImportBatch`). It writes:

- `work/prep/batches/batch-NNN.json`: at most 50 receipts each, and under the
  route's 11 MB body limit. Each row carries `importSourceId`, `qbTxnId`,
  `qbEntity`, the reading in cents, and the file as base64 with its type. No row
  carries a reimbursement field.
- `work/prep/review.json`: every unit left out, with the reason. A receipt with no
  QuickBooks match, or several, whose lines don't come to its total, or whose
  transaction another message also matched, waits here for a person. A file too
  large for the route goes in by the ordinary upload.

Read `review.json` and a sample of each batch before sending anything. A re-run
replaces the batches.

## 5. Import in batches

Sign in to checkin as a finance user in a browser. Copy the request's `Cookie`
header from the browser's network panel into the shell, then send the first batch
alone:

```bash
read -rs CHECKIN_COOKIE
```

```bash
curl --fail-with-body -X POST "$CHECKIN_URL/api/receipts/import" -H "Content-Type: application/json" -H "Cookie: $CHECKIN_COOKIE" --data-binary @work/prep/batches/batch-001.json
```

The answer lists each row as `processed`, with its id and state, or `skipped`.
One bad row refuses the whole batch with every problem named, and nothing is
written. A batch can be sent again safely: rows already loaded, by
`importSourceId`, are skipped. Send the rest one at a time once the first has
been checked in step 6.

## 6. Verify

- Every row of the answer is `processed` or `skipped`. A row with an `error` stays
  in `flow_error`; restart it from the finance queue.
- Open a few imported receipts in the app: retailer, date, total, lines and file
  match the original.
- In the expense lane, the imported receipts end at `qb_skipped`, and QuickBooks
  shows no new entries for them.

## First run, on a small real sample

Before the full load, the owner runs steps 1–6 against a handful of real receipts,
from a mailbox export with a few messages, on the dev instance. That run needs real
data and a real key, so it is the owner's.
