# A signed note when the receipt is lost

Design for submitting an expense with a signed note in place of a lost receipt. Code read at `main` `123ed569d`. No code, migration or production data was written or read.

## Problem

Someone buys something for the organization and loses the receipt. The app has no way to take that expense: every expense starts from a receipt file. The Financial Policy lets a signed note stand in for a lost receipt, with tighter approval, so today that happens on paper, outside the app.

The app also can't stop the workaround. Anyone can upload a text file or a photo of a handwritten note, type the amounts themselves, and it goes through as an ordinary receipt. Nobody approving it is told there was no receipt, and the policy's limit on notes is never applied.

## Objective

A person who lost a receipt can say what they bought, sign that statement, and have it approved, booked and kept like any other expense. Everyone who approves it sees that it is a note and why. A note at or over the policy limit, or outside a program budget, can't reach the books without a Board member.

## Executive summary

- **The person who paid** picks "I lost the receipt" on the upload page, types the details, says why there is no receipt, and signs.
- **Program approvers, finance and the Board** see a "No receipt: signed note" mark and the reason on the expense. Below $50 in a program budget, the usual people sign. Otherwise a Board member is always one of the signers.
- **QuickBooks** gets the same Bill or Purchase as today, with "note in lieu of receipt" in the memo. The note itself stays in the app.
- **Unchanged:** the receipt's states, line matching, buckets, capital review, the $2,000 Board approval, posting, and every household and one-step-per-person rule.
- **Cost:** eight small PRs, two of them security-boundary PRs, one additive migration in each of two databases, and no column drops.

The main choice is that a note is a receipt record with a reason and no file. It is not a new kind of expense. Everything after the receipt already works from typed details, so only the start, the signature and one approval rule are new.

Seven questions for the owner are [below](#questions-for-the-owner). Question 1 comes first, because this feature contradicts a rule on the books.

## What the person does

1. On the upload page they choose "I lost the receipt". The file box goes away.
2. They enter the store, the date, each item with its price, any tax, shipping, tip, fee or discount, and the total. These are the fields "I'll type the details" asks for today, with the same checks.
3. They enter why there is no receipt. This is required, and a blank one is refused.
4. They say whether someone is to be reimbursed, as today.
5. The next page shows the whole note as it will be kept, above this statement and a "Sign this note" button:

   > I paid for these items for the organization. The details above are true to the best of my knowledge. I don't have the receipt, for the reason given. I haven't been repaid for this purchase, and I haven't submitted it another way.

   On a card charge the first and last sentences read "I made this purchase for the organization with its card" and "I haven't submitted it another way".

**Who may start one.** Whoever may upload a receipt today. A note can't be mailed in, and can't record a gift of goods, which has its own way in without a receipt.

**Who signs.** On a reimbursement, the person reimbursed, even when someone else typed the note. On a card charge, the person who typed it, who must be the one who made the purchase. A person reimbursed who has no account is covered by the existing rule: a Board member without a conflict confirms on their behalf, gives a reason, and takes no other step on the expense.

**What signing means.** Signing is the existing confirmation step, with the statement added. For a reimbursement it is already the submitter's signature. For a card charge it is a signature on the note only, because a card charge has no submitter seat. The signature records the signer, the time and the full text they saw.

## Where it enters the pipeline

```
note typed ─▶ receipt record, no file ─▶ checks ─▶ signed ─▶ line matching ─▶ expense ─▶ sign-off ─▶ QuickBooks
              (skips reading)                                 └────────── as for any receipt ──────────┘
```

| Step | Today | For a note |
|---|---|---|
| Start | `receiptService.upload` with typed details starts at `uploaded`, skipping OCR | Same call and route, with a `noteReason` and no file. The input schema accepts exactly one of the two. |
| Checks | `RUN_PIPELINE`: missing details, duplicate, sums, submitter review, finance review | Same order and same states. `needsSubmitterReview` also holds for an unsigned note, so a card-charge note waits for its signature too. |
| Signature | `submitterConfirm` or `confirmAsReimbursee` sets `reviewedAt` and `reviewedByUserId` | Same functions. The audit row also keeps the signed text. |
| Hand-off | `CompletedReceiptSchema` carries the receipt to workflow-mapping, then to expense | One new optional field, `noteInLieuReason`. |
| Expense | `intakeService.createExpense` | Also writes the note flag and the reason. |

**Lines and accounts.** The person types the lines, so nothing has to be read. From there a line is treated like any other: workflow-mapping matches it to a catalog part, or a person marks it non-inventory; finance gives it a bucket; its account comes from the account mapping, or from finance by hand. A note always has a date, a total and at least one line, because the upload form and the pipeline already refuse a receipt without them. It therefore never waits on finance for having no date or no lines, the two cases in which an expense's own data can't make a QuickBooks entry.

**Storage in the receipt database.** One nullable column, `noteReason`, on the receipt's details. A value there is what makes the receipt a note. `fileKey` is already nullable. `fileHash` is not, so a note stores the hash of its own id, which matches no other receipt. The receipt page and the duplicate comparison show the note where they would show the file, because a missing file reads as an error today.

**An alternative rejected.** The app could write the note out as a text file and store it as the receipt's file, so nothing downstream would notice. That file would be wrong after the first correction, stored files are write-once, and the approval rule would still need the flag.

## Who approves

The limit is compared with the note's total, not with each line. "At or over" is the stricter reading of a policy that says "below $50" in one place and "above $50" in another.

| Note | Approves the line | Then | Then |
|---|---|---|---|
| Reimbursement, program bucket, under the limit | The bucket's approver | Finance | |
| Reimbursement, program bucket, at or over | The bucket's approver | Finance | A Board member |
| Reimbursement, org-level bucket, any amount | A Board member, as today | Finance | |
| Card charge, program bucket, under the limit | The bucket's approver | Finance | |
| Card charge, program bucket, at or over | The bucket's approver | Finance | A Board member |
| Card charge, org-level bucket, any amount | Nobody, as today | Finance | A Board member |

The card-charge rows depend on question 2, and every Board cell depends on question 3.

In code this is one more reason in `takesBoardSeat` (`packages/expense/src/lib/signoff.ts`): the expense is a note, and either its total reaches the limit or the line's bucket is org-level, unless the line is an org-level reimbursement, which a Board member approves already. The seat takes a recorded signature. A recorded Board authorization doesn't replace it, because that authorizes the purchase and says nothing about the missing receipt.

Existing rules apply with no change:

- The submitter, the person reimbursed and their households can't approve or sign.
- One person signs one step of an expense, and nobody signs while someone in their household holds another step.
- The Board signs after finance. If nobody independent is left, the expense is held for the Board to resolve.
- A reimbursement to a non-member takes a Board seat anyway. One Board signature covers both reasons.
- At $2,000 or more the Board's approval must also be recorded in words.
- A note over the capital thresholds goes to capital review.

**The limit is read live**, as the $2,000 amount is. Lowering it adds the Board seat to open notes; closed expenses are left alone.

**What approvers see.** A bucket approver reads only `internal` fields, so the reason is stored at that tier. Otherwise the person asked to accept the missing receipt couldn't read why it is missing. The form says that approvers will read it. The signer's name stays `pii`, seen by finance and the Board, as for every expense today.

## What QuickBooks gets, and what is kept

QuickBooks gets the entry it would get with a receipt: a Bill to the person's Vendor, or a Purchase from the payment account, with the same lines, accounts and Classes. The memo, which today holds the store's name, becomes `<store> (note in lieu of receipt)`. The app sends no files to QuickBooks today and this doesn't change that. The reason isn't sent either, because it is free text that may say something personal.

Matching still runs before creating. If finance already booked the purchase by hand, the note links to that entry and the app doesn't touch its memo.

The app keeps, for audit:

- the note's details, lines and reason on the receipt record, which is never deleted;
- the signature: who, when, the full text signed, and who signed on whose behalf and why;
- every edit before and after signing, and every signature that was cleared;
- each approval on the expense, as today.

## When things go wrong

**The receipt turns up before the note is approved as a receipt.** The person discards the note and uploads the receipt. Nothing has reached finance.

**The receipt turns up later.** The uploader, the person reimbursed or finance attaches it to the note. The note stays a note, and its signatures stand, because they were given without the receipt and were enough. The note then has a file, kept for as long as any approved receipt's. If the receipt shows a different amount, finance rejects the expense while it is open and the person submits the receipt; once it is booked, finance corrects QuickBooks by hand, because the app only adds to the books. This needs question 6. If the receipt is uploaded as a new one instead, the duplicate check below holds it for finance.

**A duplicate of a receipt.** Today two receipts match on the same file, or the same store with the same date and total, order number or receipt number. Someone writing from memory may get the store's name or the date slightly wrong, so this design gives a note one wider test: the same exact total, dated within seven days, whatever the store. As now, a match is held for finance to decide and is never refused automatically.

**A duplicate of a card charge.** A charge submitted with its receipt is caught by the same test. A charge finance booked by hand is found by the QuickBooks match, on exact amount and payment account within the match window, and is linked, not booked twice.

**A note is refused.** Finance rejects it as a receipt, with a reason, or an approver raises an exception on the expense and finance rejects it there, which closes the whole expense. Both exist today, with their emails. A second note for the same purchase matches the rejected one, and finance sees the earlier reason.

**A note is edited after signing.** Any change to the store, date, amounts, lines or reason clears the signature, whoever makes it, and the note waits to be signed again. This is stricter than for a receipt in two ways. Today a person's own edits keep their confirmation, and finance may correct a card charge without its submitter. Neither can hold for a note, because the signed statement is the only evidence there is. Once the note is approved as a receipt it is read-only.

**One person files many notes.** Finance and the Board see, on the expense, how many notes the same person had approved in the last 12 months and their total. It is counted from the expenses, so there is no second record, and it blocks nothing: a person decides. Splitting one purchase into two notes under the limit shows up here too. Policy also lets the Treasurer or the Board withdraw the use of notes; see question 5.

**Someone uploads a paper note as a receipt.** The app can't detect this. Finance rejects it and asks for a note, and the upload page points to "I lost the receipt".

## The unused columns

There are two, both in the expense database, both added in one migration. The rule that read them was removed in PR 2066 because nothing ever set the flag.

| Column | Decision |
|---|---|
| `expenses.note_in_lieu_of_receipt` (default false) | **Use as it is.** It is written once, when the expense is built. |
| `org_settings.note_in_lieu_limit_cents` (default 5000) | **Use as it is.** It becomes a setting again. |

One column is added beside the flag: `note_in_lieu_reason`, nullable, `internal`. A `CHECK` keeps the two in step: the flag is true exactly when there is a reason. Every existing row passes it, and so does every row the previous release writes.

The Expenses settings page doesn't show the limit today, although "note in lieu" is one of its search keywords. PR 3 adds the field, which makes the keyword true.

## Build order

The form ships last, and in a later release than PRs 2 and 3. `CompletedReceiptSchema` drops fields it doesn't know, so a server still running the old code would turn a note into an ordinary receipt with no limit. With no form, no note can exist until every running server knows what one is.

| PR | Contents | Check that proves it |
|---|---|---|
| 1. Boundary | The classifications for `noteReason` on the receipt view and for finance's count of earlier notes, and that count in the expense detail's `returns` | Strip tests: an uploader sees only their own note's reason; a bucket approver sees neither the count nor the signer |
| 2. Expense intake | The `CompletedReceipt` field, the `note_in_lieu_reason` migration, and intake writing both columns | Integration: a payload with a reason builds a flagged expense through workflow-mapping; one without builds an unflagged one; the `CHECK` refuses a mismatch |
| 3. Sign-off and limit | The rule in `takesBoardSeat`, the setting, the settings field, and the note's mark, reason and count on the expense page | Unit: every row of the approval table at $49.99 and $50.00, and one Board signature covering a non-member's note. Integration: a $50 note missing its Board signature never reaches the outbox |
| 4. QuickBooks memo | The memo text | Unit on `composeWrite`: a note's memo is marked, a receipt's is unchanged |
| 5. The note as a receipt | The `noteReason` migration, input schema, signing, clearing the signature on edit, and the wider duplicate test. The upload route refuses a note until PR 6 | Integration: an unsigned card-charge note doesn't finalize; each kind of edit clears the signature; a note and a receipt with one total and different stores are held |
| 6. The form | "I lost the receipt", the signing page, the note in place of the file, and the upload route accepting it | Flow test: file, sign, approve, finance signs, Board signs, and the expense is ready to post; the same note without the Board signature isn't |
| 7. Boundary | The route entry for attaching a late receipt | Permission test: only the note's uploader, the person reimbursed and finance are admitted |
| 8. Attach a late receipt | The route and the button | Integration: attaching to an approved note keeps its signatures and adds the file; a second attach is refused |

PRs 3, 4 and 5 each need PR 2, and PR 6 needs all of them. PRs 7 and 8 wait for question 6. The lasting parts of this doc move into `RECEIPT.md`, `RECEIPT_PIPELINE.md` and `EXPENSE_QB.md` with the PRs that build them, and the last PR deletes this file.

## Rules this relies on

| Rule | Source |
|---|---|
| Below $50 and within a Board-approved program budget, a signed note may be reimbursed on the approval of the program's leader or treasurer and the Treasurer. Above that, or outside a program budget, it needs the Board. The Treasurer or the Board may withdraw this from a program, an area or a person. | Financial Policy, Art. IX §§IX.2, IX.4, as summarized in an earlier version of this repo's docs. See question 1. |
| A reimbursement is signed by the person submitting it, a program approver or a Board member, and the Treasurer. A non-member's needs the Board. | Financial Policy, Art. IX §§IX.2, IX.3 |
| Nobody decides a matter for themselves or their household. | Ethics Policy, Art. III §III.5 |
| Purchases of $2,000 or more are reviewed by the Board. | Procurement Policy, Art. III |
| The person reimbursed signs by confirming the receipt as read. Submitting it is not the signature. | Owner decision |
| A Board member confirms, with a reason, for someone who has no account. | Owner decision |
| A finalized receipt is read-only. Possible duplicates go to finance and are never refused automatically. | Current behavior |
| The app only adds to the books; corrections are finance's. | Standing principle |
| Missing or ambiguous data takes the stricter reading. | Standing principle |

## Questions for the owner

1. **May we retire the rule that says notes are handled outside the app?** The current written rule is that the Treasurer enforces the limits on notes outside the app, and that the app doesn't record notes at all. This feature contradicts it. *Recommendation: yes, retire it when the form ships, and check the wording of Art. IX against the current policy first.* The $50 limit and the withdrawal right in this design come from an older summary of that article, not from the policy itself. **This one blocks PR 3.**

2. **May a note cover a purchase on the organization's card, or only a reimbursement?** The policy summary speaks only of reimbursement. *Recommendation: allow both, under the same limits.* A cardholder loses receipts too, the money is already spent, and refusing the note would leave the charge with no record in the app. **This looks like Board policy.**

3. **When a note "needs the Board", is one Board member's signature enough?** The alternative is a decision by the whole Board, recorded in words, as for $2,000 purchases. *Recommendation: one Board member without a conflict.* The app already reads "with Board approval only" that way for a non-member's reimbursement, and a full Board decision over a $60 purchase would stall it for weeks. **This looks like Board policy.**

4. **Must the person show proof that they paid, such as a line from a bank statement?** *Recommendation: no.* The policy summary asks for a signed note only. Statements show unrelated private spending, and the app keeps files exactly as received. An approver who doubts a note can ask for proof before signing. If the answer is yes, the note form needs a file box and PR 5 grows. **This looks like Board policy.**

5. **Should the app enforce a withdrawal, so that a named person or program can't file notes?** *Recommendation: not at first.* The count of earlier notes shows finance the pattern, and finance can reject a note. A block list is worth building once someone has actually been withdrawn.

6. **May a receipt that turns up be attached to a note that is already approved?** Today an approved receipt is read-only. *Recommendation: yes, once, adding the file and changing nothing else.* Otherwise the best evidence has to be uploaded as a duplicate and rejected, and a rejected receipt's file is deleted after a year, while an approved one's is kept for at least seven.

7. **Who may change the $50 limit?** *Recommendation: finance may lower it, and only the Board may raise it above $50.* That is how the $2,000 amount works. The other choice is the Board alone, as for the everyday card-charge limits.
