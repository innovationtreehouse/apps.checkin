import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Merge-repoint exhaustiveness guard over every Person foreign key, in two
 * assertions: nothing unlisted, nothing stale.
 *
 * A participant merge has to decide something about EVERY foreign key pointing
 * at `Person`. A relation the merge's control flow skips is invisible: no compiler
 * error and no failing test, though `RawBadgeLog` (RESTRICT) would make the
 * merged-away row undeletable and `PersonRole` (CASCADE) would destroy a security grant
 * with no audit row.
 *
 * So the key set is DERIVED from the schema at test time and matched against
 * the annotated DISPOSITIONS map below. Add a Person FK to schema.prisma and
 * this test fails until someone writes down what the merge does with it.
 *
 * The four dispositions:
 *   - repointed        the row moves to the survivor
 *   - deduped          moved unless the survivor already has the equivalent
 *                      row, in which case the duplicate is deleted
 *   - pre-refused      a collision here refuses the whole merge before the
 *                      transaction opens (a human has to settle it first)
 *   - deliberately-left the row stays where it is, for a stated reason
 *
 * ponytail: the map is declarative — it does not grep route.ts to prove the
 * repoint still exists. Deleting a repoint is caught by the per-relation
 * integration cases in route.integration.test.ts (each one fails if its
 * `updateMany` goes away); a text grep here would just match some other line
 * using the same field name. This guard closes the OTHER half — a relation
 * nobody considered at all.
 */

const SCHEMA = join(__dirname, '..', '..', '..', '..', '..', '..', '..', 'prisma', 'schema.prisma');

/**
 * Every `<Model>.<fkField>` in the schema whose relation targets `Person`,
 * read out of the schema rather than listed here: a Person FK nobody thought
 * about is exactly the blind spot this test exists to close, and a hand-kept
 * key set reopens it the day someone adds one.
 *
 * Matches the to-one side only (`foo Person @relation(fields: [fooId], ...)`),
 * which is where the FK column and its `onDelete` actually live — the `Person[]`
 * back-reference carries neither.
 *
 * ponytail: line-oriented regex, matching how this schema is actually written.
 * Two shapes it cannot see, neither of which occurs here — if either ever does,
 * this parser is what needs upgrading (to the DMMF, which knows both):
 *   - an `@relation(...)` wrapped across multiple lines
 *   - an implicit many-to-many (`Person[]` on both sides, no `fields:` at all),
 *     whose FKs live in a generated join table rather than in either model
 */
function personForeignKeys(): string[] {
    const out: string[] = [];
    let model: string | null = null;
    for (const line of readFileSync(SCHEMA, 'utf8').split('\n')) {
        const start = /^model\s+(\w+)\s*\{/.exec(line);
        if (start) {
            model = start[1];
            continue;
        }
        if (line.trim() === '}') {
            model = null;
            continue;
        }
        if (!model) continue;
        // `name  Person?  @relation(... fields: [nameId] ...)` — `Person[]` is the
        // back-reference and is deliberately not matched.
        const rel = /^\s+\w+\s+Person\??\s+@relation\((.*)/.exec(line);
        const fk = rel && /fields:\s*\[(\w+)\]/.exec(rel[1]);
        if (fk) out.push(`${model}.${fk[1]}`);
    }
    return out.sort();
}

/**
 * What the merge (`lib/person/merge/execute.ts`) does with each Person FK. Every entry names the FK's
 * `onDelete` too, because that is what decides how bad "do nothing" is: RESTRICT
 * blocks a later delete outright, CASCADE destroys the row silently, SET NULL
 * quietly erases whichever fact the column recorded.
 */
const DISPOSITIONS: Record<string, string> = {
    // ── repointed: the same human did this, so it follows the survivor ────────
    'Account.userId': 'repointed (CASCADE) — step 5 updateMany. Login follows the survivor.',
    'BackgroundCheckAttestation.reviewerId': 'repointed (RESTRICT) — loop-or-skip. A shared process is pre-refused above (#1686): the same human attesting under two identities needs investigation, not a silent move.',
    'BackgroundCheckAttestation.subjectPersonId': 'repointed (SET NULL) — loop-or-skip on bgSubjectKey. Two collision classes are pre-refused: one reviewer naming both identities (the unique triple), and the cross-role case where one record reviewed a check naming the other, which would otherwise become a self-review.',
    'Event.attendanceConfirmedById': 'repointed (SET NULL) — who confirmed attendance is a staff-action audit fact; left behind it reads as nobody.',
    'FacilityClose.closedById': 'repointed (SET NULL) — who closed the facility is an audit fact; left behind it reads as a deleted closer.',
    'OrgMembershipProcess.zohoSignerPersonId': 'repointed (SET NULL) — who the agreement request is addressed to, and who signed; the same human follows the survivor.',
    'OrgMembershipProcess.subjectPersonId': 'repointed (SET NULL) — step 5 updateMany, then archiveDuplicatePersonBg and archiveDuplicateKva leave the survivor exactly one open PERSON_BG and one open Key Volunteer agreement.',
    'SigningRequest.subjectPersonId': 'deliberately-left (SET NULL) — nothing reads SigningRequest yet; the delete clears it, and the drift report re-copies it from the agreement row, which the merge repoints.',
    'SigningRequest.claimedById': 'deliberately-left (SET NULL) — nothing reads SigningRequest yet; the delete clears it, and the drift report re-copies it from zohoSignerPersonId, which the merge repoints.',
    'SigningRequest.signedById': 'deliberately-left (SET NULL) — nothing reads SigningRequest yet; the delete clears it, and the drift report re-copies it from zohoSignerPersonId, which the merge repoints.',
    'MembershipPayment.recordedById': 'deliberately-left (SET NULL) — nothing reads MembershipPayment yet; the delete clears who recorded a manual payment, and the application keeps it in manualPaymentById.',
    'MembershipPayment.refundedById': 'deliberately-left (SET NULL) — nothing reads MembershipPayment yet; the delete clears who recorded a refund, and its audit row keeps it.',
    'PaymentPlanRequest.requestedById': 'deliberately-left (SET NULL) — nothing reads PaymentPlanRequest yet, and nothing writes the requester before the plan dual writes; the delete clears it.',
    'PaymentPlanRequest.decidedById': 'deliberately-left (SET NULL) — nothing reads PaymentPlanRequest yet; the delete clears who decided, and the decision audit row keeps it.',
    'PresenceEvent.personId': 'repointed (CASCADE) — the append-only presence log projects visits, so events left on the merged-away person would be deleted with its row; the log follows the survivor like RawBadgeLog does.',
    'PersonMerge.toId': 'repointed (RESTRICT) — an earlier merge\'s archive row naming this record as ITS survivor. Repointed, not chained: the archive answers "where is this person now", and RESTRICT means a row left here would block the delete.',
    'PersonRole.grantedById': 'repointed (SET NULL) — swept AFTER the holder pass, so a granter stamp on a row the dedupe just deleted is not counted as moved.',
    'AgreementDocumentVersion.adoptedById': 'repointed (RESTRICT) — an updateMany in execute.ts. Which Board member adopted a version is an audit fact, and a row left behind would block the delete.',
    'AgreementMinimumChange.changedById': 'repointed (RESTRICT) — an updateMany in execute.ts. Which Board member changed a minimum is an audit fact, and a row left behind would block the delete.',
    'BudgetOwner.ownerId': 'repointed (RESTRICT) — an updateMany in execute.ts. The bucket owner approves its lines; the same human keeps approving as the survivor.',
    'ListSyncState.lastIntentActorId': 'repointed (SET NULL) — which Board member recorded the intent is an audit fact; left behind it reads as nobody.',
    'ListSyncState.personId': 'deduped (RESTRICT) — moved to the survivor; for a list both have a row for, the survivor keeps its own unless it holds no choice. Differing choices (OUT vs IN/applied) are refused before and under the locks.',
    'Program.leadMentorId': 'repointed (SET NULL) — an updateMany in execute.ts.',
    'ProgramExternalContact.createdById': 'repointed (SET NULL) — who added the contact is an audit fact.',
    'ProgramParticipant.reservedById': 'repointed (SET NULL) — an updateMany in execute.ts. Who reserved a place is an audit fact; left behind it reads as nobody.',
    'ReservationNotice.personId': 'repointed (RESTRICT) — an updateMany in execute.ts. Notices are rows ordered by createdAt with no unique key, so the survivor\'s summary nets both sides\' rows per program; an unsent one left behind would block the delete.',
    'ProgramInstance.leadMentorId': 'repointed (SET NULL) — step 5 updateMany, same as Program.leadMentorId (the offering-tier lead of a run follows the survivor).',
    'RawBadgeLog.personId': 'repointed (RESTRICT) — the FK that makes a later Person delete possible at all. Plain updateMany; no unique constraint.',
    'TrustedAdult.disclosedById': 'repointed (RESTRICT) — an updateMany in execute.ts.',
    'TrustedAdult.trustedAdultPersonId': 'repointed (SET NULL) — an updateMany in execute.ts.',
    'TrustedAdultReview.decidedById': 'repointed (SET NULL) — which board member decided the review, same audit-fact rationale.',
    'Visit.personId': 'repointed (RESTRICT) — step 3 updateMany. Both-sides-open is refused, before the transaction and again under the locks; an open visit that races in after that refuses the merge rather than staying behind.',

    // ── deduped: bare joins, where a duplicate carries no extra decision ──────
    'CorporationLead.personId': 'deduped (RESTRICT) — bare join, the duplicate is deleted.',
    'CorporationMember.personId': 'deduped (RESTRICT) — bare join, the duplicate is deleted.',
    'PersonRole.personId': 'deduped (CASCADE) — PK is (personId, role). Each role of the merged-away person, read in the transaction, moves through setRoleFlag: granted to the survivor (a no-op when it already holds it), then revoked from the merged-away person, so the role guards run and every change writes an audit row. Never left on the merged-away person, because CASCADE would destroy the grant with its row. Person\'s legacy role mirrors are then rewritten from an in-transaction read of the survivor\'s final rows.',
    'BudgetOwnerTreasurer.personId': 'deduped (RESTRICT) — bare join on (budgetOwnerId, personId); moved, or deleted when the survivor already treasures that bucket.',
    'ProgramAdministrator.personId': 'deduped (RESTRICT) — bare join on (programId, personId); moved, or deleted when the survivor already administers that program.',
    'ProgramVolunteer.personId': 'deduped (RESTRICT) — bare join, the duplicate is deleted.',
    'ProgramOrderSeat.personId': 'deduped (CASCADE) — the seats an order spent move to the survivor; one the survivor already holds for the same order and program is the same seat, so the copy is deleted. Left behind, the delete would cascade the seats away and free them.',
    'PersonMailAlias.personId': 'deduped (CASCADE) — moved with the email, which it extends for receipt mail; an alias equal to the survivor\'s final sign-in address is deleted. Moved and deleted ids are in the audit tally.',
    'RSVP.personId': 'repointed/deduped/pre-refused (RESTRICT) — moved when only one side has it; a past-event duplicate is deleted; a FUTURE-event duplicate is pre-refused, because which answer is real is a human call.',

    // ── pre-refused: a collision here is a decision the merge must not make ───
    'ProgramParticipant.personId': 'pre-refused (RESTRICT) — a shared enrollment carries a seat and a payment. Refused before the transaction and again under the locks; a `left` row from a later race refuses the merge.',
    'ToolStatus.personId': 'repointed/deduped/pre-refused (RESTRICT) — moved when only one side has it; a same-level duplicate is deleted; two different levels for one human is a decision an operator makes, not a merge.',

    // ── deliberately left ─────────────────────────────────────────────────────
    'Session.userId': 'deliberately-left (CASCADE) — deleted, not moved: a session is an auth artifact, and there is no reason for the survivor to inherit the merged-away login.',
};

describe('merge repoint drift guard', () => {
    const keys = personForeignKeys();

    // An empty/short parse would make both assertions below pass vacuously, so
    // the schema read is asserted rather than trusted.
    it('derives the Person foreign keys from the schema', () => {
        expect(keys).toEqual(expect.arrayContaining([
            'PersonRole.personId', 'RawBadgeLog.personId', 'BackgroundCheckAttestation.subjectPersonId',
        ]));
        expect(keys.length).toBeGreaterThanOrEqual(22);
    });

    it('every Person foreign key has a merge disposition', () => {
        // A new one of these must be handled in lib/person/merge/execute.ts and recorded above.
        // "It does not need handling" is itself a disposition — write it down as
        // deliberately-left with the reason, so the next reader inherits it.
        expect(keys.filter((k) => !(k in DISPOSITIONS))).toEqual([]);
    });

    it('has no stale disposition (a listed FK the schema no longer has)', () => {
        const live = new Set(keys);
        expect(Object.keys(DISPOSITIONS).filter((k) => !live.has(k)).sort()).toEqual([]);
    });
});
