/**
 * The rules for enrolling a person in a program and for taking their place away:
 * who may act, the limits and the Board's override, free against paid, and which
 * paid places an exit refuses. A refusal comes back as a value for the route to
 * send; anything unexpected throws.
 */
import { ServiceError } from "@checkin/component-kit";
import prisma from "@/lib/prisma";
import type { EnrollmentBasis, Prisma, Program, ProgramParticipant } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import type { AuthenticatedUser } from "@/types/auth";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { personActor } from "@/lib/auditActor";
import { sendHandEnrollmentConfirmation, sendNotification } from "@/lib/notifications";
import { deleteAndReleaseHold, ENROLLMENT_CLOSED, type ExitOptions, lockProgramForClaim, placesLeft, PROGRAM_ENDED_NO_CLAIMS, SALE_ENDED, withdrawParticipant } from "@/lib/program/capacity";
import { ageBand, type AgeFacts, checkProgramAge, isKnownAdult } from "@/lib/programAge";
import { hasHouseholdConflict, sharesHousehold } from "@/lib/conflictOfInterest";
import { householdHasAdultLead, householdLeadship, householdLeadsWhere, setsHouseholdAges } from "@/lib/household/leads";
import { NO_ADULT_LEAD_REFUSAL } from "@/lib/household/adultLead";
import { isMembershipFeeSettled } from "@/lib/orgMembership";
import { isProgramCheckoutBroken } from "@/lib/programCheckout";
import { isProgramStoreClosed } from "@/lib/programs/storeClosed";
import { changeProgramStockWith } from "@/lib/shopify/stock";
import { isSaleEnded } from "@/lib/programs/saleState";
import { orgToday } from "@/lib/appSettings";
import { PROGRAM_ENDED_PAYMENT } from "@/lib/programs/checkoutSignature";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { householdMayEnrol, NO_EMERGENCY_CONTACT_TO_ENROL } from "@/lib/emergencyContacts/service";
import { enrollByHandIn, readMatchedOrder, refuseUnusableOrder, type MatchedOrder } from "@/lib/programs/enrollByHand";
import { enrollPlace, reenrollPlace } from "@/lib/programs/enrollmentCommands";
import { isFreeProgram } from "@/lib/programs/freePlace";
import { isMemberPlaceFree, memberPlaceSeat, NEVER_PAID_FREE_PLACE, ZERO_PRICE_PLACE } from "@/lib/programs/memberPrice";
import { OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL } from "@/lib/programs/rules/handEnrollment";
import { openPersonAgreementOnEngage } from "@/lib/membership/personAgreementTriggers";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/roleChecks";

/** The session roles these rules read. */
export type EnrollmentActor = Pick<AuthenticatedUser, "id" | "isSysadmin" | "isBoardMember" | "isFinance">;

export type EnrollmentLimitCode =
    | "ENROLLMENT_CLOSED" | "SALE_ENDED" | "MEMBERS_ONLY"
    | "AGE_MISSING" | "EXACT_AGE_NEEDED" | "TOO_YOUNG" | "TOO_OLD" | "OUTSIDE_AGE_RANGE"
    | "FULL";

/** A program limit the Board may seat someone past. */
export type EnrollmentLimit = { code: EnrollmentLimitCode; message: string };

/**
 * A refusal to send as it stands; `requiresOverride` marks one the Board may override.
 * `limits` names every limit that applies, and is there only when this actor may override them.
 */
export type Refusal = { refused: { status: number; error: string; requiresOverride?: true; limits?: EnrollmentLimit[] } };

/**
 * An enroll request, already parsed: `orderId` is empty unless the basis is a matched order.
 * An `override` waives the limits in `acknowledgedLimits`, or every limit when that is unset.
 */
export type EnrollRequest = { basis: EnrollmentBasis | null; orderId: string; note: string; override: boolean; acknowledgedLimits?: readonly string[] };

export type EnrollOutcome = Refusal | { enrollment: ProgramParticipant; warning?: string };

/** A removal request, already parsed; an unset mode removes a PENDING place and withdraws an ACTIVE one. */
export type ExitRequest = { reason: string; mode: "remove" | "withdraw" | undefined };

export type ExitOutcome = Refusal | { idempotent: true } | { warning?: string; notice?: string };

export const RESERVED_PLACE = "This place is reserved. The family confirms or declines it; its leader, an administrator or the Board unreserves it.";
export const STOCK_WARNING = "Participant enrolled, but the Shopify inventory change failed. Capacity may be out of sync — check System Status > Link Status.";
export const PRICE_JUST_CHANGED = "This program's price just changed. Reload the page to see it, then enroll again.";
export const PROGRAM_FULL = "Program has reached maximum capacity.";
export const ALREADY_ENROLLED = "Participant is already enrolled in this program.";

const refuse = (status: number, error: string): Refusal => ({ refused: { status, error } });
const overridable = (error: string): Refusal => ({ refused: { status: 400, error, requiresOverride: true } });

const EXACT_AGE_NEEDED = "This program has an age limit, and this person's exact age isn't on file yet. A lead of their household must add it on My Household before they can enroll.";

/** A limit as judged; `refusal` is the text for someone who may not override it, where that differs. */
type JudgedLimit = EnrollmentLimit & { refusal?: string };

function ageLimit(program: Pick<Program, "minAge" | "maxAge" | "startAt">, person: AgeFacts): JudgedLimit | null {
    // Age as of program start. A declared adult with no DOB is handled inside
    // checkProgramAge: over-25 satisfies a youth minimum like "16 and up".
    const check = checkProgramAge(
        person,
        { minAge: program.minAge, maxAge: program.maxAge, asOf: program.startAt },
    );
    if (check.ok) return null;
    switch (check.label) {
        case "Exact age needed": return { code: "EXACT_AGE_NEEDED", message: "This program has an age limit, and this person's exact age isn't on file yet.", refusal: EXACT_AGE_NEEDED };
        case "DOB missing": return { code: "AGE_MISSING", message: "Participant Date of Birth is missing." };
        case "Too young": return { code: "TOO_YOUNG", message: `Participant must be at least ${program.minAge} years old.` };
        case "Too old": return { code: "TOO_OLD", message: `Participant maximum age is ${program.maxAge} years old.` };
        case "Adult": return { code: "OUTSIDE_AGE_RANGE", message: "Participant is outside this program's age range." };
    }
}

/** Every limit but capacity that applies to this person on this program, in the order they are refused. */
function enrollmentLimits(program: Program, person: AgeFacts, feeSettled: boolean, today: Date): JudgedLimit[] {
    const limits: JudgedLimit[] = [];
    if (program.enrollmentStatus === "CLOSED") limits.push({ code: "ENROLLMENT_CLOSED", message: ENROLLMENT_CLOSED });
    // The off-sale date closes new claims at once; the daily sweep only records it.
    if (isSaleEnded(program, today)) limits.push({ code: "SALE_ENDED", message: SALE_ENDED });
    // Judged on the person being enrolled, not the lead enrolling them. Fee-settled, not
    // ACTIVE: it admits a paid household awaiting background clearance, matching the read gates.
    if (program.orgMemberOnly && !feeSettled) limits.push({ code: "MEMBERS_ONLY", message: "This program is for Treehouse Members only." });
    const age = ageLimit(program, person);
    if (age) limits.push(age);
    return limits;
}

/** Enroll `personId` in `programId`, or say why not. */
export async function enrollParticipant(programId: number, personId: number, request: EnrollRequest, actor: EnrollmentActor): Promise<EnrollOutcome> {
    const { basis, orderId, note, override, acknowledgedLimits } = request;

    // Capacity is counted under a row lock inside the enroll transaction
    // below, so no _count is fetched here.
    const currentProgram = await prisma.program.findUnique({
        where: { id: programId }
    });
    if (!currentProgram) {
        return refuse(404, "Program not found");
    }
    const today = await orgToday();

    const currentUserId = actor.id;
    const isSelfEnrollment = currentUserId === personId;
    const isSysAdminOrBoard = hasAnyRole(actor, SYSADMIN_OR_BOARD);
    const isBoardOrFinance = !!(actor.isBoardMember || actor.isFinance);

    const participantData = await prisma.person.findUnique({
        where: { id: personId },
        select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, householdId: true }
    });

    const leadRecord = participantData?.householdId
        ? await prisma.person.findFirst({
            where: { id: currentUserId, ...householdLeadsWhere(participantData.householdId) },
            select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true }
        })
        : null;

    if (!isSelfEnrollment && !isSysAdminOrBoard && !leadRecord && !(basis && isBoardOrFinance)) {
        return refuse(403, "Forbidden: Not authorized to enroll this participant. Program leads cannot manually add participants.");
    }
    // After the authorization check, so a caller who may not enroll them can't learn whether an id exists.
    if (!participantData) return refuse(404, "Person not found");

    // While no lead of the household is a known adult, nobody in it enrolls anyone. An
    // actor with no age on file is asked for it by the refusals below instead.
    const actorAge = isSelfEnrollment ? participantData : leadRecord;
    if (!basis && actorAge && ageBand(actorAge, today) !== "unknown"
        && !(await householdHasAdultLead(prisma, participantData.householdId, today))) {
        return refuse(403, NO_ADULT_LEAD_REFUSAL);
    }

    // Enrolling someone takes on their payment, so a household lead acting for
    // them must be a known adult; a youth or unknown-age lead stays a lead.
    if (!isSelfEnrollment && !isSysAdminOrBoard && !basis && leadRecord && !isKnownAdult(leadRecord, today)) {
        return refuse(403, ageBand(leadRecord, today) === "youth"
            ? "A household lead under 18 can't enroll a participant."
            : "Add your date of birth (or confirm you are over 25) before enrolling someone.");
    }

    // Conflict of interest: an override and a hand enrollment are both one-actor
    // decisions, so neither may be spent on yourself or your own household.
    // Self is its own leg — an actor with no household is not caught by the
    // household comparison, but is still enrolling themselves. This is the
    // single notion of "own household" here; `leadRecord` above answers a
    // different question (may you act for this person at all).
    const isConflicted = isSelfEnrollment
        || await hasHouseholdConflict(prisma, currentUserId, participantData.householdId);

    // Only the Board or Finance, outside their own household, enroll without a store payment.
    if (basis && (!isBoardOrFinance || isConflicted)) {
        return refuse(403, isConflicted
            ? OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL
            : "Only the Board or Finance enroll someone without a store payment.");
    }
    const order: MatchedOrder | null = basis === 'MATCHED_ORDER' ? await readMatchedOrder(orderId) : null;

    // A family that claimed in time can pay until the program ends: an existing
    // PENDING claim skips every limit below (capacity would count its own row) and
    // gets the 409 the program page folds back into its checkout. Once ended, the
    // Board settles it by hand.
    const existingClaim = await prisma.programParticipant.findUnique({
        where: { programId_personId: { programId, personId } },
        select: { status: true },
    });
    if (existingClaim?.status === 'PENDING') {
        // The claim already passed every limit; enrolling it by hand stands for a payment
        // made outside the app, so neither the off-sale date nor the program's end refuses it.
        if (basis) {
            const { result: enrollment, landed } = await changeProgramStockWith(currentProgram, "enroll-by-hand",
                async (tx) => {
                    await lockLiveHouseholdsOf(tx, [personId]);
                    const { row, delta } = await enrollByHandIn(tx, currentProgram, personId, basis, order, currentUserId, note, today);
                    return { result: row, delta };
                }, { inRequest: true });
            await sendHandEnrollmentConfirmation(personId, currentProgram.name, basis);
            return { enrollment, ...(!landed && { warning: STOCK_WARNING }) };
        }
        if (currentProgram.phase === 'FINISHED') return refuse(400, PROGRAM_ENDED_PAYMENT);
        return refuse(409, ALREADY_ENROLLED);
    }
    // A reservation becomes an enrollment only when the family confirms it.
    if (existingClaim?.status === 'RESERVED') {
        return refuse(409, RESERVED_PLACE);
    }

    // Said before the limits, so nobody is asked to waive one for a person already in.
    if (existingClaim?.status === 'ACTIVE') return refuse(409, ALREADY_ENROLLED);

    // Re-judged under the lock below; this answers the common case before any other check.
    if (currentProgram.phase === 'FINISHED') return refuse(409, PROGRAM_ENDED_NO_CLAIMS);

    // Staff adding from the roster are exempt, so the front desk can fix the contact afterwards.
    const mayManageRoster = (isSysAdminOrBoard || isBoardOrFinance) && !isConflicted;
    if (!mayManageRoster && !(await householdMayEnrol(prisma, participantData.householdId))) {
        return refuse(400, NO_EMERGENCY_CONTACT_TO_ENROL);
    }

    // The Board and sysadmins may seat someone past every limit, capacity included, but
    // never themselves or their own household. Their limits are judged once, under the lock
    // in the transaction below, so every refusal nobody can override comes first.
    const mayOverride = isSysAdminOrBoard && !isConflicted;
    const feeSettled = await isMembershipFeeSettled(personId);

    if (!mayOverride) {
        // An early refusal; the lock in the transaction below decides.
        const [first] = enrollmentLimits(currentProgram, participantData, feeSettled, today);
        if (first) return overridable(first.refusal ?? first.message);

        // Only a KNOWN adult may commit THEMSELVES to a program (and to its
        // Shopify charge). Everyone else needs a household lead to enroll
        // them — the guardian-consent line at 18, independent of the
        // program's own minAge/maxAge above. Unverifiable age refuses too,
        // and routes to the age capture the enroll page already offers.
        if (isSelfEnrollment && !isKnownAdult(participantData, today)) {
            return refuse(403, ageBand(participantData, today) === "youth"
                ? "A household lead must enroll a participant under 18."
                : await setsHouseholdAges(prisma, currentUserId, participantData.householdId)
                    ? "Add your date of birth (or confirm you are over 25) before enrolling yourself."
                    : "A household lead must add your date of birth before you can enroll yourself.");
        }
    }

    // The claim is PENDING (awaits payment) unless the program is free, or its member
    // price is $0 and this person's household gets that price. A hand
    // enrollment writes the claim and activates it in the same transaction. A board
    // parent overriding a soft limit for their own household still pays — the
    // override bypasses limits, not the fee.
    const isFree = isFreeProgram(currentProgram);
    if (basis && isFree) {
        return refuse(400, "A free program takes no payment, so enroll without saying what it stands for.");
    }
    const memberPlaceFree = !basis && await isMemberPlaceFree(currentProgram, personId);
    const owesNothing = isFree || memberPlaceFree;

    // Fail closed on a priced-but-unsellable program: PENDING means "awaits a
    // Shopify payment", and a priced program with no variant has nothing to
    // pay through — the seat would sit PENDING forever. A hand enrollment needs
    // no store payment, so it still goes through.
    // No requiresOverride: an override cannot make the program sellable.
    if (!owesNothing && !basis && isProgramCheckoutBroken(currentProgram, await isProgramStoreClosed())) {
        return refuse(400, "This program has a price but no payment link set up, so enrollment can't be paid for. An admin must fix the Shopify link in program-ops before anyone can enroll.");
    }

    // A hand enrollment's row, its stamp and its stock change commit in one transaction,
    // so a crash leaves all or none. What a crash can still leave is a recorded change
    // not yet pushed; it stays owed in the carry and the daily heal lands it.
    const byHand = (tx: TxClient) => basis && !isFree
        ? enrollByHandIn(tx, currentProgram, personId, basis, order, currentUserId, note, today)
        : null;
    const key = { programId, personId };
    const { result: { enrollment, limits }, landed: stockLanded } = await changeProgramStockWith(currentProgram, "enroll", async (tx): Promise<{ result: { enrollment: ProgramParticipant | null; limits?: EnrollmentLimit[] }; delta: number }> => {
        await lockLiveHouseholdsOf(tx, [personId]);
        // Phase, sale state and capacity are judged under the row lock right before insert, so
        // neither a concurrent end, a close, a cap cut nor another enroller can be raced past.
        await lockProgramForClaim(tx, programId, 1, !mayOverride, mayOverride ? undefined : today);
        // What the family owes was decided on the prices read above. A 400, because the page reads a 409 as already enrolled.
        const locked = await tx.program.findUniqueOrThrow({ where: { id: programId } });
        if (locked.orgMemberOnly !== currentProgram.orgMemberOnly
            || locked.orgMemberPriceCents !== currentProgram.orgMemberPriceCents
            || locked.nonOrgMemberPriceCents !== currentProgram.nonOrgMemberPriceCents) {
            throw new ServiceError(400, PRICE_JUST_CHANGED);
        }
        if (mayOverride) {
            const applying: EnrollmentLimit[] = enrollmentLimits(locked, participantData, feeSettled, today).map(({ code, message }) => ({ code, message }));
            if (locked.maxParticipants !== null && await placesLeft(tx, programId, locked.maxParticipants) < 1) {
                applying.push({ code: "FULL", message: PROGRAM_FULL });
            }
            const waived = (limit: EnrollmentLimit) => override && (!acknowledgedLimits || acknowledgedLimits.includes(limit.code));
            if (!applying.every(waived)) {
                if (order) await refuseUnusableOrder(tx, currentProgram, personId, order);
                return { result: { enrollment: null, limits: applying }, delta: 0 };
            }
        }
        // One row per (person, program): a withdrawn place is reactivated, never created again.
        const seat = memberPlaceFree ? memberPlaceSeat(currentProgram) : { columns: {}, delta: 0 };
        const row = existingClaim?.status !== 'WITHDRAWN'
            ? await enrollPlace(tx, key, owesNothing, currentUserId, seat.columns)
            : await reenrollPlace(tx, key, owesNothing, currentUserId, seat.columns);
        if (!row) return { result: { enrollment: null }, delta: 0 };
        const hand = await byHand(tx);
        return hand ? { result: { enrollment: hand.row }, delta: hand.delta } : { result: { enrollment: row }, delta: seat.delta };
    }, { inRequest: true });
    if (limits) return { refused: { status: 400, error: limits[0].message, requiresOverride: true, limits } };
    if (!enrollment) {
        return refuse(409, ALREADY_ENROLLED);
    }

    await sendNotification(personId, 'PROGRAM_ENROLLMENT', { programName: currentProgram.name });
    await openPersonAgreementOnEngage(personId);

    // The stock writer has already logged and emailed the board when a push failed.
    return { enrollment, ...(basis && !stockLanded && { warning: STOCK_WARNING }) };
}

async function owesShortfall(programId: number): Promise<boolean> {
    const row = await prisma.program.findUnique({ where: { id: programId }, select: { shopifyStockCarry: true } });
    return (row?.shopifyStockCarry ?? 0) < 0;
}

async function isLeadOfParticipant(actorId: number, personId: number): Promise<boolean> {
    const hh = await householdLeadship(actorId);
    if (!hh?.isLead) return false;
    const participant = await prisma.person.findUnique({ where: { id: personId }, select: { householdId: true } });
    return sharesHousehold(hh.householdId, participant?.householdId);
}

/** Remove or withdraw `personId` from `programId`, or say why not. */
export async function exitParticipant(programId: number, personId: number, request: ExitRequest, actor: EnrollmentActor): Promise<ExitOutcome> {
    const { reason } = request;

    const currentProgram = await prisma.program.findUnique({
        where: { id: programId }
    });

    if (!currentProgram) {
        return refuse(404, "Program not found");
    }

    const currentUserId = actor.id;
    const isSelfRemoval = currentUserId === personId;
    const isLeadMentor = currentProgram.leadMentorId === currentUserId;
    const isSysAdminOrBoard = hasAnyRole(actor, SYSADMIN_OR_BOARD);

    // A household lead may withdraw only an unpaid enrollment, a $0 member place or a free
    // program's never-paid place: a paid withdrawal (refund, restock) is the board's
    // call. Enforced by the conditional exit below, not a separate read, so a payment
    // landing mid-request cannot slip through.
    const isHouseholdLeadPath = !isSelfRemoval && !isLeadMentor && !isSysAdminOrBoard;
    // Same for an adult removing themselves: a paid place is not the household's
    // to withdraw — only the Board removes it.
    // "Paid" is decided on the place, not the program's price today: a place with
    // an order or an approved scholarship/payment plan stays paid even if the Board
    // later zeroes the price. A free program's never-paid place stays theirs.
    // ponytail: places paid before shopifyOrderId existed carry no order, so on a
    // still-priced program only PENDING goes; a backfill would let this drop the free-program condition.
    // The filter reads the prices itself, under the program row lock the exit takes, so
    // a price set mid-request counts.
    const unpaidWhere: Prisma.ProgramParticipantWhereInput = { OR: [{ status: 'PENDING' }, NEVER_PAID_FREE_PLACE] };
    // Staff removing a place in their own household (or their own) has a
    // conflict of interest (Ethics Policy Art. III §III.5): they keep only the
    // household's own unpaid withdrawal, and someone outside removes a paid place.
    const isLeaderOrSysAdminOrBoard = isLeadMentor || isSysAdminOrBoard;
    const subject = isLeaderOrSysAdminOrBoard && !isSelfRemoval
        ? await prisma.person.findUnique({ where: { id: personId }, select: { householdId: true } })
        : null;
    const isConflictedStaff = isLeaderOrSysAdminOrBoard
        && (isSelfRemoval || await hasHouseholdConflict(prisma, currentUserId, subject?.householdId));
    // Only the Board removes a paid place, with a written reason (Standards of
    // Conduct §XVI.3). The Board role is read from the database, not the session.
    const isBoardRemoval = isLeaderOrSysAdminOrBoard && !isConflictedStaff
        && !!(await prisma.person.findUnique({ where: { id: currentUserId }, select: { isBoardMember: true } }))?.isBoardMember;
    const unpaidOnly = !(isBoardRemoval && reason);
    if (isHouseholdLeadPath && !(await isLeadOfParticipant(currentUserId, personId))) {
        return refuse(403, "Forbidden: Not authorized to remove this participant");
    }
    // A lead ending another member's place must be a known adult, as when enrolling them.
    if (isHouseholdLeadPath) {
        const lead = await prisma.person.findUnique({
            where: { id: currentUserId },
            select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true },
        });
        const today = await orgToday();
        if (!lead || !isKnownAdult(lead, today)) {
            return refuse(403, lead && ageBand(lead, today) === "youth"
                ? "A household lead under 18 can't withdraw a participant."
                : "Add your date of birth (or confirm you are over 25) before withdrawing someone.");
        }
    }

    // Withdrawal is a household lead's action, not a youth's: beyond matching
    // the enroll gate, withdrawing a scholarship-held seat releases inventory
    // back to Shopify below — a financial side effect a youth must not fire.
    if (isSelfRemoval && !isSysAdminOrBoard) {
        const self = await prisma.person.findUnique({
            where: { id: personId },
            select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true },
        });
        if (self && !isKnownAdult(self, await orgToday())) {
            return refuse(403, "A household lead must withdraw a participant under 18.");
        }
    }

    const current = await prisma.programParticipant.findUnique({
        where: { programId_personId: { programId, personId } },
        select: { status: true },
    });
    if (!current || current.status === 'WITHDRAWN') {
        return { idempotent: true };
    }
    // A reservation is declined or unreserved on its own routes, never removed or withdrawn here.
    if (current.status === 'RESERVED') {
        return refuse(409, RESERVED_PLACE);
    }

    // "remove" deletes a place nobody really took up; "withdraw" keeps the row
    // as history. Unchosen, a PENDING place is removed and an ACTIVE one
    // withdrawn. Either exit is pinned to the status read here, so a payment
    // landing mid-request gets a 409 instead of an exit chosen for the old status.
    const mode = request.mode ?? (current.status === 'ACTIVE' ? 'withdraw' : 'remove');
    // A $0 member place was never paid for, so a lead of its household may end it, whatever
    // else they are on this program. Nobody else gains it: not its leader, nor another member.
    const mayEndZeroPrice = unpaidOnly && current.status === 'ACTIVE' && await isLeadOfParticipant(currentUserId, personId);
    const endable = mayEndZeroPrice ? { OR: [unpaidWhere, ZERO_PRICE_PLACE] } : unpaidWhere;
    const only: Prisma.ProgramParticipantWhereInput = {
        AND: [{ status: current.status }, unpaidOnly ? endable : {}],
    };

    // A seat taken out of Shopify without a payment — a scholarship hold, or
    // a comped/approved place — goes back on sale (+1) with the exit, exactly
    // once (see deleteAndReleaseHold / withdrawParticipant). The audit commits
    // with the exit, so no exit goes unrecorded.
    const exitOptions: ExitOptions = {
        inRequest: true,
        audit: {
            actor: personActor(currentUserId),
            record: (enrollment) => mode === 'withdraw'
                ? { action: 'EDIT', newData: { ...enrollment, ...(reason && { reason }) } }
                : { action: 'DELETE', oldData: enrollment, ...(reason && { newData: { reason } }) },
        },
    };
    let exit: Awaited<ReturnType<typeof withdrawParticipant>>;
    try {
        exit = mode === 'withdraw'
            ? await withdrawParticipant(programId, personId, currentProgram, only, exitOptions)
            : await deleteAndReleaseHold(programId, personId, currentProgram, only, exitOptions);
    } catch (error) {
        if (!isPrismaError(error, 'P2025')) throw error;
        exit = null;
    }
    if (!exit) {
        const row = await prisma.programParticipant.findUnique({
            where: { programId_personId: { programId, personId } },
            select: { status: true, claimedAtZeroPrice: true },
        });
        // The place may be comped or approved rather than paid for, so no refusal here says which.
        if (unpaidOnly && row?.status === 'ACTIVE') {
            if (isSelfRemoval && row.claimedAtZeroPrice) {
                return refuse(403, "A lead of your household must give up this place.");
            }
            if (isConflictedStaff) {
                return refuse(403, "This place is in your own household; someone outside your household must remove it.");
            }
            if (isBoardRemoval) {
                return refuse(400, "A written reason is required to remove this place.");
            }
            if (isLeaderOrSysAdminOrBoard) {
                return refuse(403, "Only the Board removes this place.");
            }
            return refuse(403, isSelfRemoval
                ? "Only the Board can withdraw you from this program; ask them."
                : "Only the Board can withdraw this person from this program; ask them.");
        }
        if (row && row.status !== 'WITHDRAWN') {
            return refuse(409, "This place changed while it was being removed. Reload and try again.");
        }
        return { idempotent: true };
    }
    const { released, shopifyOk } = exit;

    // Nothing here may reveal whether a scholarship hold existed: this route
    // is reachable by the program's lead mentor, who must never see
    // scholarship / payment-plan status. So no enrollment echo, no
    // `released` flag, and the hold-release warning is staff-only. The audit
    // log above keeps the full row server-side.
    const outcome: { warning?: string; notice?: string } = {};
    if (isSysAdminOrBoard && released && !shopifyOk) {
        outcome.warning = "Participant removed, but the Shopify inventory release failed. Capacity may be out of sync — check System Status > Link Status.";
    }

    // Advise a manual Shopify restock only when a paid removal freed a
    // tracked seat; `released` covers the holds and comps put back (+1).
    // Staff-only: a lead mentor or self-removing parent can't act on Shopify
    // inventory, so the advisory is noise (and a foot-gun) for them.
    const hasShopifyVariant = !!currentProgram.shopifyVariantId;
    // After the sale ends a freed seat is not resold, so there is nothing to advise.
    // An over-capacity program (negative carry) owes this seat to its shortfall, not to the store.
    if (isSysAdminOrBoard && !released && current.status === 'ACTIVE' && currentProgram.maxParticipants !== null && hasShopifyVariant && !isSaleEnded(currentProgram, await orgToday())
        && !(await owesShortfall(programId))) {
        outcome.notice = "Seat freed. This enrollment held a seat in Shopify; it was NOT put back on sale automatically. If you want it available for a paying family, add +1 to this program's inventory in Shopify.";
    }
    return outcome;
}
