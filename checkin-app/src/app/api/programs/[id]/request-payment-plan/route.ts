import { NextResponse } from "next/server";
import { orgToday } from "@/lib/appSettings";
import { logger, logBackendError } from "@/lib/logger";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { apiError } from "@/lib/api-response";
import { isComponentHttpError, parseId } from "@checkin/component-kit";
import { ageBand, isKnownAdult } from "@/lib/programAge";
import { payerRefusal } from "@/lib/programs/rules/payerRefusal";
import { changeProgramStockWith, StockNotRecordedError } from "@/lib/shopify/stock";
import { requestPaymentPlanWithHold, requestPaymentPlanWithoutHold, retryPaymentPlanWithoutHold } from "@/lib/programs/enrollmentCommands";
import { ScholarshipRequestKind } from "@/generated/prisma/client";
import { scholarshipRequestKindLabel } from "@/lib/scholarshipRequestKind";
import { resolveScholarshipRecipients, enqueueReviewTeam, enqueueScholarshipAck, type ScholarshipRecipient } from "@/lib/scholarshipEmails";
import { deliverOutbox } from "@/lib/emailOutbox";
import type { DbClient } from "@/lib/db-client";
import { config } from "@/lib/config";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { householdLeadsWhere, setsHouseholdAges } from "@/lib/household/leads";
import { householdMayEnrol, NO_EMERGENCY_CONTACT_TO_ENROL } from "@/lib/emergencyContacts/service";
import { parsePersonId, readObjectBody } from "@/app/api/programs/[id]/requestBody";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

function isScholarshipRequestKind(value: unknown): value is ScholarshipRequestKind {
    return Object.values<unknown>(ScholarshipRequestKind).includes(value);
}

export const POST = withAuth({}, async (req, auth, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;

    try {
        const programId = parseId(id, "program ID");

        const body = await readObjectBody(req);
        if (!body.personId) {
            return apiError("personId is required", 400);
        }
        const personId = parsePersonId(body.personId);
        const kind = body.kind ?? null;

        // An absent kind records as null rather than 400: during a rolling deploy's
        // drain window a stale tab still POSTs without one, and losing the request
        // is worse than not knowing which ask it was. A present-but-wrong kind is
        // still a client bug, so that does fail.
        if (kind !== null && !isScholarshipRequestKind(kind)) {
            return apiError("kind must be SCHOLARSHIP, PAYMENT_PLAN or UNSURE", 400);
        }
        // Spread, not a plain value: writing `null` would let a kind-less hold-failed
        // retry erase a kind the family already stated. A retry that carries one overwrites.
        const kindData = kind ? { scholarshipRequestKind: kind } : {};

        const participant = await prisma.programParticipant.findUnique({
            where: {
                programId_personId: {
                    programId,
                    personId
                }
            },
            include: { person: true, program: true }
        });

        if (!participant) {
            return apiError("Participant not found in program", 404);
        }

        // Authorization: only the participant themselves, a lead of their household,
        // or a isSysadmin/board member may request a payment plan for this enrollment.
        // Without this gate any authenticated user could open a fee-help
        // request on an arbitrary participant's enrollment (IDOR). Deliberately NOT the
        // program's lead mentor: scholarship requested/denied is board/finance-
        // confidential, and a program volunteer should neither initiate it nor
        // observe the hardship fields.
        const currentUserId = auth.user.id;
        const isSelf = currentUserId === personId;
        const isSysAdminOrBoard = hasAnyRole(auth.user, SYSADMIN_OR_BOARD);

        const leadRecord = !isSelf && !isSysAdminOrBoard && participant.person?.householdId
            ? await prisma.person.findFirst({
                where: { id: currentUserId, ...householdLeadsWhere(participant.person.householdId) },
                select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true }
            })
            : null;

        if (!isSelf && !isSysAdminOrBoard && !leadRecord) {
            return apiError("Forbidden: Not authorized to request a payment plan for this participant", 403);
        }

        // Same rule as the enroll route's lead path: only a known adult lead takes on a payment.
        const today = await orgToday();
        if (leadRecord && !isKnownAdult(leadRecord, today)) {
            return apiError(ageBand(leadRecord, today) === "youth"
                ? "A household lead under 18 can't request a payment plan."
                : "Add your date of birth (or confirm you are over 25) before requesting a payment plan.", 403);
        }

        // A scholarship request IS a payment situation, so it is not a youth's to
        // make about themselves — a household lead does it. Same known-adult rule
        // as the enroll route.
        const selfBand = isSelf ? ageBand({
            dateOfBirth: participant.person?.dateOfBirth ?? null,
            isDeclaredAdult: participant.person?.isDeclaredAdult,
            ageToCome: participant.person?.ageToCome,
        }, today) : null;
        if (selfBand === "youth") {
            return apiError("A household lead must request a payment plan for a participant under 18.", 403);
        }
        const householdId = participant.person?.householdId;
        if (selfBand === "unknown") {
            const setsOwnAge = !householdId || await setsHouseholdAges(prisma, currentUserId, householdId);
            return apiError(setsOwnAge
                ? "Add your date of birth (or confirm you are over 25) before requesting a payment plan."
                : "A household lead must add your date of birth before you can request a payment plan.", 403);
        }

        if (participant.status !== 'PENDING') {
            return apiError("This enrollment is not awaiting payment", 409);
        }

        // A denied request is not sent again: the family keeps the place and may still pay,
        // and follows up with finance. The requestFlag CAS also refuses a denied row, so a
        // denial that lands after this read is kept.
        if (participant.feeHelpRequest === 'DENIED') {
            return apiError(await deniedRequestMessage(await mayPayForPlace(currentUserId, { personId, householdId }, today)), 409);
        }

        const isExternalAdmin = isSysAdminOrBoard && !isSelf && !(await hasHouseholdConflict(prisma, currentUserId, householdId));
        if (!isExternalAdmin && !(await householdMayEnrol(prisma, householdId))) {
            return apiError(NO_EMERGENCY_CONTACT_TO_ENROL, 400);
        }

        const personName = participant.person?.name || 'A household member';
        const programName = participant.program?.name || 'a program';
        // A participant with no household has no leads to acknowledge; the review team is still told.
        const recipients: ScholarshipRecipient[] = participant.person?.householdId
            ? await resolveScholarshipRecipients(participant.person.householdId, personId)
            : [];
        // The request's emails, written with the flip that records it.
        const requestEmails = async (db: DbClient, holdFailed: boolean): Promise<number[]> => [
            ...(await enqueueReviewTeam(db, "scholarship.programReview",
                { personName, programName, requestKind: scholarshipRequestKindLabel(kind), actionLink: `${config.baseUrl()}/finance-ops/payment-plan` })),
            ...(holdFailed
                ? await enqueueScholarshipAck(db, recipients, "scholarship.ackProgramHoldFailed", {}, `the household of ${personName}`)
                : await enqueueScholarshipAck(db, recipients, "scholarship.ackProgram", { programName }, `the household of ${personName}`)),
        ];
        // Hold ledger: APPLICATION takes a seat out of Shopify's pool (-1), stamping
        // inventoryHeldAt so every later release path (withdrawal / payment) or approval
        // knows there's a hold to account for. The -1 fires only when inventoryHeldAt goes
        // null -> now; a re-POST on a row already holding writes nothing.
        // Both stamps are compare-and-set on status: 'PENDING' (matching
        // approve/refuse) — the findUnique status read above is stale by write
        // time, and without this a concurrent approval (ACTIVE, hold consumed
        // to null) would match takeHold, re-stamp the hold, fire a second -1,
        // and reopen a resolved scholarship.
        // The request flag's false→true flip is the transition, claimed by one CAS so a
        // double-submit notifies once: the loser sees the flag already set and matches 0.
        // The flip, the hold stamp and the -1 commit in one transaction: a finance approval
        // never sees the request flag without its hold, and the -1 is owed the moment the hold is.
        const key = { programId, personId };
        const outcome = { flipped: 0, held: 0 };
        const emails: number[] = [];
        let warning: string | undefined;
        try {
            await changeProgramStockWith(participant.program, "scholarship-hold", async (tx) => {
                emails.length = 0;
                Object.assign(outcome, await requestPaymentPlanWithHold(tx, key, kindData));
                if (outcome.flipped > 0 && outcome.held > 0) emails.push(...(await requestEmails(tx, false)));
                return { result: null, delta: outcome.held > 0 ? -1 : 0 };
            }, { inRequest: true });
        } catch (error) {
            // Only a failed -1 falls back; any other error is a 500.
            if (!(error instanceof StockNotRecordedError)) throw error;
            outcome.held = 0;
            emails.length = 0;
            // The -1 could not be recorded (the stock writer has alerted the sysadmin list), so neither
            // was the hold. A fresh request stands without one: PENDING_HOLD_FAILED
            // { status: PENDING, inventoryHeldAt: null, feeHelpRequest: OPEN }
            // — a legitimate state, NOT a bug: the board finishes
            // placing the hold (Shopify Hold Reconciliation queue → Confirm manual hold), and
            // the 7-day non-payment sweep skips an open request. inventoryHeldAt: null keeps a held row (denied or not) untouched.
            outcome.flipped = await prisma.$transaction(async (tx) => {
                const count = await requestPaymentPlanWithoutHold(tx, key, kindData);
                if (count > 0) emails.push(...(await requestEmails(tx, true)));
                return count;
            });
            // A hold-failed retry: the request is already recorded; a stated kind still overwrites.
            const retried = outcome.flipped > 0 || (await retryPaymentPlanWithoutHold(prisma, key, kindData)) > 0;
            if (retried) {
                // Applicant-facing: never tell them to retry — the request is
                // recorded and the board finalizes it. Nothing is required of them.
                warning = "Your scholarship / payment-plan request has been recorded and the Scholarship Review Team notified. A seat-reservation step needs a board member to finish it — nothing more is required from you.";
            } else {
                // A concurrent request placed the hold after this one's -1 failed: that request recorded it, and its kind stands.
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId, personId } },
                    select: { status: true, feeHelpRequest: true, inventoryHeldAt: true },
                });
                if (!(row?.status === 'PENDING' && row.feeHelpRequest === 'OPEN' && row.inventoryHeldAt)) throw error;
            }
        }
        // Nothing matched: a denial may have committed after the read above.
        if (outcome.flipped === 0 && outcome.held === 0 && warning === undefined) {
            const current = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId } },
                select: { feeHelpRequest: true },
            });
            if (current?.feeHelpRequest === 'DENIED') return apiError(await deniedRequestMessage(await mayPayForPlace(currentUserId, { personId, householdId }, today)), 409);
        }

        // Written only by the flip that records the request: a fresh hold or a hold-failed request,
        // never a hold-failed retry or the losing half of a double-submit.
        await deliverOutbox(emails);

        // Deliberately no raw ProgramParticipant echo: non-board callers (self /
        // household lead) must not read the hardship fields (feeHelpRequest,
        // inventoryHeldAt) off this response.
        const responseObj: Record<string, unknown> = { success: true };
        if (warning) responseObj.warning = warning;
        return NextResponse.json(responseObj);
    } catch (error) {
        if (isComponentHttpError(error)) {
            return apiError(error.message, error.status);
        }
        logger.error("Payment plan request error:", error);
        await logBackendError(error, "POST /api/programs/[id]/request-payment-plan");
        return apiError("Failed to request payment plan", 500);
    }
});

/** Whether to tell the caller they can pay for this place. A lead of its household always is; checkout asks for a missing age. */
async function mayPayForPlace(callerId: number, place: { personId: number; householdId: number | undefined }, today: Date): Promise<boolean> {
    const caller = await prisma.person.findFirst({
        where: { id: callerId },
        select: { householdId: true, isHouseholdLead: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true },
    });
    if (!caller) return false;
    if (caller.isHouseholdLead && caller.householdId === place.householdId) return true;
    return payerRefusal({ isLead: false, payer: caller, ownPlaceOnly: callerId === place.personId, today }) === null;
}

/** The refusal for a denied request: who can pay, and where the family follows up, never an invented address. */
async function deniedRequestMessage(mayPay: boolean): Promise<string> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { financeContactEmail: true } });
    const financeEmail = settings?.financeContactEmail?.trim();
    const followUp = financeEmail ? `please email finance at ${financeEmail}` : "please contact the Board";
    const whoPays = mayPay ? "You can still pay for the place." : "A household lead must pay for the place.";
    return `The scholarship or payment-plan request was not approved, so it can't be sent again. ${whoPays} To follow up, ${followUp}.`;
}
