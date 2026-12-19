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
| Operator | The mailbox export; Claude Code installed and signed in, for the OCR batch; a checkout with `npm ci` done | 1–4 |
| QuickBooks reader | Access to run reports in QuickBooks Online; for the final pull, the QuickBooks consent token (see `packages/quickbooks/README.md`) | 4 |
| Finance | The FINANCE role in the app | 5–6 |

Keep the working folder outside the repository. It holds real receipts, and
nothing in it may be committed. The same goes for any QuickBooks report export.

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

## 3. Read the files

This step needs Claude Code installed and signed in on the operator's machine:
`claude -p "say hello"` must answer in the shell first. No API key is needed. The
script's CLI flags were checked against Claude Code 2.1.143 (`claude --version`).
If a later version rejects one, the run stops at the first unit and shows the
CLI's error.

```bash
npx tsx packages/receipt/scripts/ocr-batch.ts --prep work/prep --limit 5
```

Reads each unit by running `claude -p` once per file, with the receipt library's
OCR schema, the one uploads use, and saves each answer under `work/prep/ocr/`. The
CLI gets only its Read tool, and each file has five minutes. Start with `--limit 5`
and read what came back before running the rest. A re-run skips units already
read; `--force` reads them again and `--only <unitId>` reads one. When `claude` is
not on the PATH, is not signed in, fails or runs out of time, the run stops and
names the unit without saving it, so fix the cause and run again.

## 4. Match against QuickBooks

The matcher ties each read receipt to the one QuickBooks transaction at its total
within 10 days of its date (`--max-days N` widens or narrows that), and runs each
row through the import route's own checks (`checkImportBatch`). A receipt matched
by another message's receipt too goes to review.

### Dry runs, from a report export

Dry runs make no QuickBooks calls. In QuickBooks Online, run the **Transaction
List by Date** report for the receipts' date range plus a week each side, with the
columns Date, Transaction Type, Num, Name, Memo/Description, Account, Split and
Amount. All transaction types are fine. Keep the report's header, so its title
shows; the matcher warns when the title is missing. The matcher reads US dates
(`MM/DD/YYYY`) and dollar amounts with comma-separated columns, as a US company
exports them. Export it as CSV into the working folder, never into the repository,
and run:

```bash
npx tsx packages/receipt/scripts/qb-match.ts --prep work/prep --qb-csv work/transactions.csv
```

The matcher skips the report's title and total rows and finds columns by their
headers. It keeps Expense, Check, Bill, Credit Card Expense and Credit Card Credit
rows, matched by the amount's size whatever its sign, and drops every other type,
printing a count of each; a Bill Payment would count its Bill twice. It writes:

- `work/prep/dry-run-review.json`: every unit left out, with the reason. A report
  row is named `report-row-N`, its row in the export counting the title rows.
  These names are not QuickBooks ids.
- `work/prep/dry-run-matched.csv`: each matched receipt beside the report row it
  matched, to read.

It prints how many receipts matched, how many went to review for each reason, and
how many report rows no receipt matched. It writes no batches, because the report
carries no QuickBooks transaction ids, and leaves any `review.json` and batches
from a `--qb` run as they were. Re-run it as often as needed.

### Building the batches

Once the dry run looks right, pull the QuickBooks transactions once for the same
period, as the QuickBooks package's README describes. The pull reads only:

```bash
npm run pull -w @checkin/quickbooks -- 2023-01-01 2023-12-31 work/qb.json
```

Then match against the pull:

```bash
npx tsx packages/receipt/scripts/qb-match.ts --prep work/prep --qb work/qb.json
```

It writes:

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
data and a signed-in Claude Code, so it is the owner's.
