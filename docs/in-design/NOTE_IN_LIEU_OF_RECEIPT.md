# A signed note when there is no receipt

Design for submitting an expense with a signed note in place of a receipt that was lost or never given. Code read at `main` `123ed569d`. No code, migration or production data was written or read.

## Problem

Someone buys something for the organization and has no receipt: they lost it, or paid cash and never got one. The app can't take that expense, because every expense starts from a receipt file. The Financial Policy (version 3.1) lets a signed note stand in when the person is to be reimbursed, with tighter approval. For a charge on the organization's card it asks for a written reason instead. Today both happen outside the app.

The app also can't stop the workaround. Anyone can upload a text file or a photo of a handwritten note, type the amounts themselves, and it goes through as an ordinary receipt. Nobody approving it is told there was no receipt, and the policy's rules for a missing receipt are never applied.

## Objective

A person with no receipt can say what they bought, sign that statement, and have it approved, booked and kept like any other expense. Everyone who approves it sees that it is a note. No note reaches the books without the approval the policy asks for: Art. IX for a reimbursement, Art. XII for a card charge.

## Executive summary

- **The person who made the purchase** picks "I don't have a receipt" on the upload page, types the details and how they paid, says why there is no receipt, and signs.
- **Program approvers, finance and the Board** see a "No receipt: signed note" mark on the expense. Finance and the Board also see the reason.
- **Reimbursements:** below $50 in a program budget, the usual people sign. Any other note also waits until a majority of the Board has agreed and the decision is recorded.
- **Card charges:** the $50 limit doesn't apply. The usual people sign, and finance decides whether to accept the missing receipt. If the purchase is neither Everyday nor Board-authorized, the expense waits until the Board's action is recorded.
- **QuickBooks** gets the same Bill or Purchase as today, with "note in lieu of receipt" in the memo. The note itself stays in the app.
- **Unchanged:** the receipt's states, line matching, buckets, capital review, posting, the $2,000 Board approval of an expense with a receipt, and every household and one-step-per-person rule.
- **Cost:** six small PRs, two of them security-boundary PRs, one additive migration in each of two databases, and no column drops.

The main choice is that a note is a receipt record with a reason and no file. It is not a new kind of expense. Everything after the receipt already works from typed details, so only the start, the signature and the approval rules for a missing receipt are new.

The owner has settled every open question. The answers are under [Owner decisions](#owner-decisions), and what the design leaves out on purpose is under [Accepted limitations](#accepted-limitations).

## What the person does

1. On the upload page they choose "I don't have a receipt". The file box goes away.
2. They enter the store, the date, each item with its price, any tax, shipping, tip, fee or discount, and the total. These are the fields "I'll type the details" asks for today, with the same checks.
3. They choose how they paid: cash, check, their own card, or other. On a card charge this is already known: the organization's card. The form never asks for a card number.
4. They enter why there is no receipt, such as "lost" or "paid cash at a yard sale". This is required, and a blank one is refused.
5. They say whether someone is to be reimbursed, as today.
6. The next page shows the whole note as it will be kept, with the purchaser's name, above this statement and a "Sign this note" button:

   > I paid for these items for the organization. The details above are true to the best of my knowledge. I don't have a receipt, for the reason given. I haven't been repaid for this purchase, and I haven't submitted it another way.

   On a card charge the first and last sentences read "I made this purchase for the organization with its card" and "I haven't submitted it another way".

Together these are what §IX.2 requires of a note: date, purchaser, vendor, item description, amount, type of payment, and the purchaser's signature. §XII.6 requires the written reason for a card charge. This design asks for it on both.

**No proof of payment is asked for.** §IX.2 lists what a note must have, and proof of payment isn't on the list. An approver who doubts a note can ask for it before signing.

**Who may start one.** Whoever may upload a receipt today. A note can't be mailed in, and can't record a gift of goods, which has its own way in without a receipt.

**Who signs.** The purchaser, always. On a reimbursement that is the person reimbursed, because only the person who paid is reimbursed. Someone else may type the note but can't sign it. On a card charge it is the person who typed the note, who must be the one who made the purchase.

**A purchaser with no account.** Today a Board member can confirm a receipt for someone who has no account. For a note that isn't enough, because §IX.2 requires the purchaser's own signature. The note waits until the purchaser signs in and signs it. A signed paper note can't be uploaded in its place.

**What signing means.** Signing is the existing confirmation step, with the statement added. For a reimbursement it is already the submitter's signature. For a card charge it is a signature on the note only, because a card charge has no submitter seat. The signature records the signer, the time and the full text they saw.

## Where it enters the pipeline

```
note typed ─▶ receipt record, no file ─▶ checks ─▶ signed ─▶ line matching ─▶ expense ─▶ sign-off ─▶ QuickBooks
              (skips reading)                                 └────────── as for any receipt ──────────┘
```

| Step | Today | For a note |
|---|---|---|
| Start | `receiptService.upload` with typed details starts at `uploaded`, skipping OCR | Same call and route, with a `noteReason`, a payment type and no file. The input schema accepts a file or a note, never both. |
| Checks | `RUN_PIPELINE`: missing details, duplicate, sums, submitter review, finance review | Same order and same states. `needsSubmitterReview` also holds for an unsigned note, so a card-charge note waits for its signature too. |
| Signature | `submitterConfirm` or `confirmAsReimbursee` sets `reviewedAt` and `reviewedByUserId` | Same functions. The audit row also keeps the signed text. `confirmAsReimbursee` refuses a Board member acting on someone's behalf. |
| Hand-off | `CompletedReceiptSchema` carries the receipt to workflow-mapping, then to expense | One new optional field, `noteInLieuReason`. |
| Expense | `intakeService.createExpense` | Also writes the note flag and the reason. |

**Lines and accounts.** The person types the lines, so nothing has to be read. From there a line is treated like any other: workflow-mapping matches it to a catalog part, or a person marks it non-inventory; finance gives it a bucket; its account comes from the account mapping, or from finance by hand. A note always has a date, a total and at least one line, because the upload form and the pipeline already refuse a receipt without them. It therefore never waits on finance for having no date or no lines, the two cases in which an expense's own data can't make a QuickBooks entry.

**Storage in the receipt database.** Two nullable columns on the receipt's details, `noteReason` and `notePaymentType`, with a `CHECK` that both are set or neither is. A reason is what makes the receipt a note. The purchaser needs no column: it is the person reimbursed, or the uploader on a card charge. The app deliberately records no payment method on an expense, and that stays true: the payment type is part of the note and isn't passed on. `fileKey` is already nullable. `fileHash` is not, so a note stores the hash of its own id, which matches no other receipt. The receipt page and the duplicate comparison show the note where they would show the file, because a missing file reads as an error today.

**An alternative rejected.** The app could write the note out as a text file and store it as the receipt's file, so nothing downstream would notice. That file would be wrong after the first correction, stored files are write-once, and the approval rule would still need the flag.

## Who approves

The policy has separate rules for the two kinds of expense, so the design does too.

### Reimbursements

§IX.2 sets the $50 limit. It is compared with the note's total, not with each line. The policy lets a note "below $50" through and sends "over $50" to the Board, which leaves exactly $50 open. This design sends it to the Board, the stricter reading.

| Note | Approves the line | Then | Also needed |
|---|---|---|---|
| Program bucket, under the limit | The bucket's approver | Finance | |
| Program bucket, at or over | The bucket's approver | Finance | The Board's decision, recorded in words |
| Org-level bucket, any amount | A Board member, as today | Finance | The Board's decision, recorded in words |

**The Board's decision.** A majority of the Board agrees, by email or at a meeting, and someone records the decision in the app. The bylaws make that an act of the Board: a majority vote at a meeting with a quorum (§II.06), or written consent by a majority of Directors without one (§II.07). The owner decided this for notes only. A non-member's reimbursement with a receipt keeps its one Board signature.

The app already has the hold and the record, for purchases of $2,000 or more. In code this is one more reason in `needsBoardApproval` (`packages/expense/src/lib/signoff.ts`): the expense is a reimbursement on a note, and its total reaches the limit or a line is in an org-level bucket. `takesBoardSeat` doesn't change. Who may record is unchanged too: a finance holder with no conflict who hasn't signed another step, or a Board member if there is none.

One thing differs from the $2,000 record. That one may name the approved budget line that covers the purchase. On a note it may not, because a budget line doesn't show that the Board accepted a missing receipt. The form for a note therefore asks for the Board's decision, its date, and whether it was made by email or at a meeting. The app stores what is typed and can't check the vote.

**Who votes.** A Director with a conflict of interest abstains, under Ethics Policy §III.5. That covers a Director whose own note it is, or whose household's. When the person reimbursed is a Director, the bylaws also require a majority of the disinterested Directors (§II.16). The form says both. The app already refuses to let anyone in the household of the submitter or the person reimbursed record the decision.

**The §IX.3 signatures still apply.** The decision is added to them and replaces none:

- the person reimbursed, by signing the note;
- the bucket's approver in a program bucket, or one Board member who isn't the Treasurer and has no conflict in an org-level one;
- the Treasurer, by finance's signature;
- the extra Board signature the app already asks for in some cases, such as a non-member's reimbursement.

**The limit is a setting**, `noteInLieuLimitCents`, on the Expenses settings page beside the others. It works exactly as the $2,000 amount does: an entry in `THRESHOLD_RULES` (`packages/expense/src/lib/threshold-rules.ts`) with $50 as its policy amount, read and saved by `settingsService.ts`. Finance may lower it, or raise it back up to $50. Only the Board may raise it above $50. It is read live, as the $2,000 amount is. Lowering it holds more open notes for the Board's decision; closed expenses are left alone.

### Card charges

The $50 limit doesn't apply. The approvals of §XII.4 stay as they are, and §XII.6 adds who may accept the missing receipt.

| Note | Approves the line | Then | Accepts the missing receipt |
|---|---|---|---|
| Program bucket | The bucket's approver | Finance | Finance, by signing |
| Org-level bucket, Everyday purchase | Nobody, as today | Finance | Finance, by signing |
| Org-level bucket, not Everyday, Board authorization recorded | Nobody, as today | Finance | Finance, by signing |
| Org-level bucket, not Everyday, no authorization recorded | Nobody, as today | Finance | The Board, by an action recorded in words |

A program bucket counts as Board-authorized because the app already reads an approved program budget that way for card charges.

The last row is stricter than a card charge with a receipt, which needs one Board member's signature there. §XII.6 asks for "a board action", which may also be to challenge the charge. So the expense is held until someone records what the Board decided, and no signature replaces it. This is the same hold and record as for reimbursements. In code it is a second reason in `needsBoardApproval`: the expense is a note and a line on it takes the Board seat of `needsBoardSeat`. Recording the action clears both, as recording an authorization does today.

§XII.6 applies once 15 days have passed without a receipt. The design applies it to every card-charge note, however early, because the person filing one is saying that no receipt is coming.

### If the Board refuses

Recording a decision releases the expense, so the form is only for a decision to pay, and says so. Today nothing records a refusal: finance can reject an expense only through an exception raised on a line that isn't approved yet, and an org-level card charge takes no exception at all.

Finance's existing "Skip" action, which needs a reason and stops the app from ever booking the expense, becomes available while an expense waits for the Board. Finance enters the refusal as the reason. A refused reimbursement then creates no Bill. A refused card charge isn't booked by the app, and finance challenges it with the card issuer, or books it by hand if it has to be paid. The change also covers a $2,000 purchase the Board refuses, because it is the same hold.

### Both kinds

Existing rules apply with no change:

- The submitter, the person reimbursed and their households can't approve or sign.
- One person signs one step of an expense, and nobody signs while someone in their household holds another step.
- The Board signs after finance. If nobody independent is left, the expense is held for the Board to resolve.
- A reimbursement to a non-member takes one Board member's signature after finance's. On a note that needs the Board's decision, it takes both.
- At $2,000 or more the Board's approval must be recorded in words. On a note that needs the Board's decision, one record covers both.
- A note over the capital thresholds goes to capital review.

**What approvers see.** The reason is free text that may say something personal, so it is stored as `personal`, like most other free-text reasons in the expense database. Finance and the Board read it, which is how the written reason reaches the Treasurer as §XII.6 requires. A bucket approver sees the mark, the store, the items and the amounts, but not the reason, and can ask the person. The person who typed the note and the person reimbursed read the reason and the payment type on their own note. When someone else typed it, the person reimbursed reads both on the page where they sign, so they see the whole note before signing it. Apart from finance and the Board, nobody else sees either. The form says who will read it. The signer's name stays `pii`, seen by finance and the Board, as for every expense today.

## What QuickBooks gets, and what is kept

QuickBooks gets the entry it would get with a receipt: a Bill to the person's Vendor, or a Purchase from the payment account, with the same lines, accounts and Classes. The memo, which today holds the store's name, becomes `<store> (note in lieu of receipt)`. The app sends no files to QuickBooks today and this doesn't change that. The reason isn't sent either, because it is free text that may say something personal.

Matching still runs before creating. If finance already booked the purchase by hand, the note links to that entry and the app doesn't touch its memo.

The app keeps, for audit:

- the note's details, lines, payment type and reason on the receipt record, which is never deleted;
- the signature: who, when, and the full text signed;
- every edit before and after signing, and every signature that was cleared;
- each approval on the expense, as today.

## When things go wrong

**The receipt turns up before the note is approved as a receipt.** The person discards the note and uploads the receipt. Nothing has reached finance.

**A duplicate of a receipt.** The existing check applies unchanged: the same store with the same date and total, order number or receipt number. A match is held for finance to decide and is never refused automatically.

**A duplicate of a card charge.** A charge submitted with its receipt is caught by the same check. A charge finance booked by hand is found by the QuickBooks match, on exact amount and payment account within the match window, and is linked, not booked twice.

**A note is refused.** Finance rejects it as a receipt, with a reason, or an approver raises an exception on a line and finance rejects it there, which closes the whole expense. Both exist today, with their emails. A refusal by the Board is covered [above](#if-the-board-refuses). A second note with the same store, date and total matches one rejected as a receipt, and finance sees the earlier reason.

**A note is edited after signing.** Any change to the store, date, amounts, lines, payment type, reason or person reimbursed clears the signature, whoever makes it, and the note waits to be signed again. This is stricter than for a receipt in two ways. Today a person's own edits keep their confirmation, and finance may correct a card charge without its submitter. Neither can hold for a note, because the signed statement is the only evidence there is, and it has to be the purchaser's. Once the note is approved as a receipt it is read-only.

**One person files many notes.** Finance and the Board see, on the expense, how many notes the same person had approved in the last 12 months. It blocks nothing. It stays in the design because it is one count over existing expenses, and it is the only sign finance gets that §IX.4 may be needed.

**The right to skip the Board is withdrawn.** Under §IX.4 the Treasurer or the Board may withdraw it from a program, from everything under a program leader, or from named people. The app doesn't enforce this. Finance signs every note, so finance holds back its signature until the Board has agreed.

**Someone uploads a paper note as a receipt.** The app can't detect this. Finance rejects it and asks for a note, and the upload page points to "I don't have a receipt".

## The unused columns

There are two, both in the expense database, both added in one migration. The rule that read them was removed in PR 2066 because nothing ever set the flag.

| Column | Decision |
|---|---|
| `expenses.note_in_lieu_of_receipt` (default false) | **Use as it is.** It is written once, when the expense is built. |
| `org_settings.note_in_lieu_limit_cents` (default 5000) | **Use as it is.** It becomes the setting described under [Reimbursements](#reimbursements). |

One column is added beside the flag: `note_in_lieu_reason`, nullable, `personal`. A `CHECK` keeps the two in step: the flag is true exactly when there is a reason. Every existing row passes it, and so does every row the previous release writes.

The Expenses settings page doesn't show the limit today, although "note in lieu" is one of its search keywords. PR 3 adds it. The schema comments on both columns describe the removed rule, and PR 3 corrects them.

## Build order

The form ships last, and in a later release than PRs 2 and 3. `CompletedReceiptSchema` drops fields it doesn't know, so a server still running the old code would turn a note into an ordinary receipt with none of these rules. With no form, no note can exist until every running server knows what one is.

| PR | Contents | Check that proves it |
|---|---|---|
| 1. Boundary | The classifications for `noteReason` and `notePaymentType` on the receipt view and for finance's count of earlier notes, and that count in the expense detail's `returns` | Strip tests: an uploader sees the reason and payment type of their own notes only; a bucket approver sees neither the reason, the count nor the signer |
| 1b. Boundary, the signing page | The same two classifications on the view the person reimbursed signs from, and that person's grant to read the reason on their own note | Strip tests: the person reimbursed sees both on their own note, a Board member included; another signed-in person sees neither |
| 2. Expense intake and memo | The `CompletedReceipt` field, the `note_in_lieu_reason` migration, intake writing both columns, and the QuickBooks memo text | Integration: a payload with a reason builds a flagged expense through workflow-mapping; one without builds an unflagged one; the `CHECK` refuses a mismatch. Unit on `composeWrite`: a note's memo is marked, a receipt's is unchanged |
| 3. Sign-off and limit | The reimbursement and card-charge rules in `needsBoardApproval`, the same rules in the finance queue's list of expenses waiting for the Board, the note's wording on the form that records the Board's decision, Skip while an expense waits for the Board, the `noteInLieuLimitCents` setting, and the note's mark, reason and count on the expense page | Unit: every row of both approval tables, reimbursements at $49.99 and $50.00, and a card charge whose rule is the same at both; finance can't raise the limit above $50 and the Board can. A non-member's reimbursement with a receipt is unchanged. Integration: a $50 reimbursement note and an unauthorized card-charge note, each with every signature but no recorded decision, show in the finance queue and never reach the outbox; recording it releases them, and skipping one takes it out of the queue unposted |
| 4. The note as a receipt | The migration for the two note columns, input schema, signing, and clearing the signature on edit. The upload route refuses a note until PR 5 | Integration: an unsigned card-charge note doesn't finalize; each kind of edit clears the signature; a Board member can't sign for the purchaser |
| 5. The form | "I don't have a receipt", the signing page, the note in place of the file, and the upload route accepting it | Flow test: a $50 reimbursement note is filed, signed, approved, signed by finance, and is ready to post once the Board's decision is recorded, not before. An Everyday card-charge note is ready once finance signs |

PR 3 needs PRs 1 and 2, PR 4 needs the same two, and PR 5 needs all of them. The rule that notes are handled outside the app is retired when PR 5 ships. The lasting parts of this doc move into `RECEIPT.md`, `RECEIPT_PIPELINE.md` and `EXPENSE_QB.md` with the PRs that build them, and PR 5 deletes this file.

## Accepted limitations

- **A receipt that turns up after the note is approved can't be attached.** The note and its signatures stand. If the receipt shows a different amount, finance corrects QuickBooks by hand once the expense is booked.
- **A note can miss a duplicate.** Someone writing from memory may get the store or date wrong, and the duplicate check then finds no match. The purchaser signs that they haven't submitted the purchase another way, and finance signs every note.
- **The app doesn't email the person when the Board refuses.** Finance tells them.
- **Withdrawals under §IX.4 are finance's to apply by hand.**
- **A purchaser who won't sign in can't use a note.**

## Rules this relies on

| Rule | Source |
|---|---|
| A reimbursement needs a receipt. With none, because of a cash purchase or a loss, it needs a note signed by the purchaser with the date, purchaser, vendor, item description, amount and type of payment. | Financial Policy, Art. IX §IX.2 |
| A note below $50 in a Board-approved program budget may be reimbursed on the approval of the program's leader or treasurer and the Treasurer. Over $50, or outside a program budget, it needs Board of Directors approval. | Financial Policy, Art. IX §IX.2 |
| The Treasurer or the Board may withdraw the right to be reimbursed on a note without Board approval, for a program, everything under a program leader, or individuals. | Financial Policy, Art. IX §IX.4 |
| A reimbursement is signed by the person submitting it, by a program approver or, outside a program budget, any Board member who isn't the Treasurer and has no conflict, and by the Treasurer. | Financial Policy, Art. IX §IX.3 |
| A non-member is reimbursed with Board of Directors approval only. | Financial Policy, Art. IX §IX.2 |
| A card charge is approved by the program approver if it is in a program budget, and by the Treasurer. If it is neither Everyday nor authorized by the Board in writing, another Board member approves too. | Financial Policy, Art. XII §XII.4 |
| A card charge with no receipt after 15 days is paid at the Treasurer's discretion if it is Everyday or Board-authorized. Otherwise it needs a Board action. The purchaser always gives the Treasurer a written reason. | Financial Policy, Art. XII §XII.6 |
| An act of the Board is a majority vote at a meeting with a quorum, or written consent by a majority of Directors without a meeting. | Bylaws §§II.06, II.07 |
| A Director with a conflict of interest abstains. | Ethics Policy, Art. III §III.5 |
| Reimbursing a Director takes the approval of a majority of the disinterested Directors. | Bylaws §II.16 |
| "Board of Directors approval" of a reimbursement on a note is a majority of the Board, recorded in the app. | Owner decision |
| Nobody decides a matter for themselves or their household. | Ethics Policy, Art. III §III.5 |
| Purchases of $2,000 or more are reviewed by the Board. | Procurement Policy, Art. III |
| The person reimbursed signs by confirming the receipt as read. Submitting it is not the signature. | Owner decision |
| Only the person who paid is reimbursed. | Owner decision |
| The app takes signed notes. This replaces the rule that notes are handled outside the app. | Owner decision |
| A Board member confirms, with a reason, for someone who has no account. A note is an exception: only the purchaser signs it. | Owner decision |
| A finalized receipt is read-only. Possible duplicates go to finance and are never refused automatically. | Current behavior |
| The app only adds to the books; corrections are finance's. | Standing principle |
| Missing or ambiguous data takes the stricter reading. | Standing principle |

## Owner decisions

1. **Board approval of a reimbursement on a note** is a majority of the Board, by email or at a meeting, recorded in the app as for $2,000 purchases. This applies to notes only.
2. **A purchaser with no account** signs in and signs the note themselves. There is no upload of a paper note.
3. **A withdrawal under §IX.4** isn't enforced in the app. Finance handles it.
4. **A late receipt** can't be attached to an approved note. It almost never happens, so this is an accepted limitation.
5. **The $50 limit** is a setting, handled as the $2,000 amount is, and not a value fixed in code.
6. **The app takes notes.** This replaces the written rule that notes are handled outside the app, which is retired when the form ships.
