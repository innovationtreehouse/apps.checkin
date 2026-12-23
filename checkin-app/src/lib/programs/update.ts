import { logger } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { maybeAnnounceOnOpen } from "@/lib/programAnnounce";
import { enqueueLeaderChange } from "@/lib/changeNotices";
import { adjustProgramInventory, setProgramInventory, STOCK_BOOKKEEPING_RESET, syncProgramPrice } from "@/lib/shopify/stock";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { validateProgramAgeBounds, isLeaderAgeEligible, checkProgramAge } from "@/lib/programAge";
import { recordSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { deliverOutbox, enqueueToList } from "@/lib/emailOutbox";
import type { TxClient } from "@/lib/db-client";
import { config } from "@/lib/config";
import { parseDateOnly } from "@/lib/time";
import { orgToday } from "@/lib/appSettings";
import { leaderEmailRefusal, programLeaderIneligibility } from "@/lib/programs/leaderEligibility";
import { classify, isSaleEnded, saleStockDelta } from "@/lib/programs/saleState";
import { heldPlacesLock, judgePriceEdit, priceLockedMessage } from "@/lib/programs/priceEdit";
import { hideBothProducts } from "@/lib/programs/saleSweep";
import { syncClaimHeld, SYNC_RUNNING } from "@/lib/programs/syncClaim";
import { fullPriceToSave } from "@/lib/programCheckout";
import { countStockTakenSeats } from "@/lib/program/capacity";
import { membershipYearLabel, programYearsTouched } from "@/lib/programYear";
import { ProgramPhase, EnrollmentStatus, type Program } from "@/generated/prisma/client";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { ServiceError } from "@checkin/component-kit";
import { isProgramNameTaken, PROGRAM_NAME_TAKEN, programNameFields } from "@/lib/programs/nameKey";
import { personActor, recordAudit } from "@/lib/auditActor";
import { assertMayTakePosition } from "@/lib/person/positionEligibility";
import { openPersonAgreementOnEngage } from "@/lib/membership/personAgreementTriggers";
import { deadlineMoveWarnings, parseReminderDays, passedReminderDays, REMINDERS_FIRST } from "@/lib/programs/reservationRules";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/roleChecks";

export interface ProgramEditor {
    id: number;
    isSysadmin: boolean;
    isBoardMember: boolean;
}

/** The PATCH body as the edit form sends it; every field is optional. */
export interface ProgramPatch {
    name?: unknown;
    leadMentorId?: unknown;
    startAt?: unknown;
    endAt?: unknown;
    appliesToYear?: unknown;
    offSaleAt?: unknown;
    orgMemberOnly?: boolean;
    publiclyVisible?: unknown;
    announceOnOpen?: unknown;
    phase?: ProgramPhase;
    enrollmentStatus?: EnrollmentStatus;
    minAge?: number | null;
    maxAge?: number | null;
    maxParticipants?: unknown;
    leadMentorNotificationSettings?: unknown;
    orgMemberPrice?: unknown;
    nonOrgMemberPrice?: unknown;
    shopifyProductId?: string | null;
    shopifyVariantId?: string | null;
    reservationsEnabled?: unknown;
    ongoing?: unknown;
    confirmationDeadline?: unknown;
    confirmationReminderDays?: unknown;
    /** The editor has seen and confirmed the deadline edit's warnings. */
    acknowledgeDeadlineWarnings?: unknown;
}

/** "acknowledge": the save waits for the editor to confirm its warnings. */
export type ProgramRefusal = "invalid" | "forbidden" | "not_found" | "conflict" | "acknowledge";

export type ProgramEditAccess =
    | { ok: true; program: Program }
    | { ok: false; refusal: ProgramRefusal; message: string };

export type ProgramUpdateResult =
    | {
        ok: true;
        program: Program;
        /** A Shopify stock or price sync that did not land; the save stands. */
        warning?: string;
        /** The sale reopened but the public product stays hidden. */
        notice?: string;
    }
    | { ok: false; refusal: ProgramRefusal; message: string };

const refuse = (refusal: ProgramRefusal, message: string) => ({ ok: false as const, refusal, message });

export const PROGRAM_NAME_MAX = 250;

/** A program name as saved: a string, trimmed, non-empty, at most PROGRAM_NAME_MAX characters. */
export function parseProgramName(name: unknown): { ok: true; name: string } | { ok: false; message: string } {
    if (typeof name !== "string") return { ok: false, message: "Program name must be text" };
    const trimmed = name.trim();
    if (!trimmed) return { ok: false, message: "Program name is required" };
    if (trimmed.length > PROGRAM_NAME_MAX) return { ok: false, message: `Program name must be ${PROGRAM_NAME_MAX} characters or fewer.` };
    return { ok: true, name: trimmed };
}

export type ProgramYearResult =
    | { ok: true; appliesToYear: number }
    | { ok: false; refusal: ProgramRefusal; message: string };

/**
 * The membership year a program with these dates runs in. Derived when the
 * dates fall inside one year; otherwise the supplied year, or a still-valid
 * stated one, must be one the dates touch. A current year counts as stated only
 * when the current dates already crossed; a derived year is never carried into
 * a crossing. Only a Board member supplies or changes a stated year, because it
 * is copied from the Board's budget approval.
 */
export async function resolveProgramYear(input: {
    startAt: Date;
    endAt: Date;
    supplied: unknown;
    current: { appliesToYear: number; startAt: Date; endAt: Date } | null;
    isBoardMember: boolean;
}): Promise<ProgramYearResult> {
    const { startAt, endAt, supplied, current, isBoardMember } = input;
    if (supplied != null && !Number.isInteger(supplied)) {
        return refuse("invalid", "appliesToYear must be a whole year");
    }
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const boundary = settings?.orgMembershipYearBoundary;
    if (!boundary) {
        return refuse("invalid", "Set the membership year boundary in Board settings before creating or re-dating a program.");
    }
    const years = programYearsTouched(boundary, startAt, endAt);
    if (years.length === 1) return { ok: true, appliesToYear: years[0] };

    const askTheBoard = refuse("forbidden", "These dates cross the membership year boundary, so the program's membership year comes from its budget approval. Ask the Board to set it.");
    const keptYear = current && years.includes(current.appliesToYear)
        && programYearsTouched(boundary, current.startAt, current.endAt).length > 1 ? current.appliesToYear : null;
    const stated = supplied as number | null | undefined;
    if (stated != null && stated !== keptYear) {
        if (!isBoardMember) return askTheBoard;
        if (!years.includes(stated)) {
            return refuse("invalid", `The membership year must be one these dates touch: ${years.map(membershipYearLabel).join(" or ")}.`);
        }
        return { ok: true, appliesToYear: stated };
    }
    if (keptYear != null) return { ok: true, appliesToYear: keptYear };
    if (!isBoardMember) return askTheBoard;
    return refuse("invalid", `These dates cross the membership year boundary. Choose the membership year from the budget approval: ${years.map(membershipYearLabel).join(" or ")}.`);
}

/** Only the program's lead mentor, a sysadmin or a board member edits it. */
export async function authorizeProgramEdit(programId: number, actor: ProgramEditor): Promise<ProgramEditAccess> {
    const program = await prisma.program.findUnique({ where: { id: programId } });
    if (!program) return refuse("not_found", "Program not found");

    const isLeadMentor = program.leadMentorId === actor.id;
    const isSysAdminOrBoard = hasAnyRole(actor, SYSADMIN_OR_BOARD);
    if (!isLeadMentor && !isSysAdminOrBoard) {
        return refuse("forbidden", "Forbidden: Only Admin, Board Members, or Program Leaders can edit");
    }
    return { ok: true, program };
}

const SALE_ENDED_REOPEN = "Sales for this program have ended. To reopen enrollment, move the off-sale date later.";

/**
 * Apply an edit to a program the actor may edit (see authorizeProgramEdit),
 * then propagate it: audit row, age re-check board email, announce-on-open,
 * Shopify stock and price.
 */
export async function updateProgram(currentProgram: Program, patch: ProgramPatch, actor: ProgramEditor): Promise<ProgramUpdateResult> {
    const programId = currentProgram.id;
    const isSysAdminOrBoard = hasAnyRole(actor, SYSADMIN_OR_BOARD);
    const today = await orgToday();

    const { name, startAt, endAt, orgMemberOnly, publiclyVisible, announceOnOpen, phase, enrollmentStatus, minAge, maxAge, maxParticipants, leadMentorNotificationSettings, shopifyProductId, shopifyVariantId } = patch;
    const reservation = parseReservationPatch(patch, currentProgram, isSysAdminOrBoard, today);
    if (!reservation.ok) return reservation;
    let leadMentorId: number | undefined;
    let namedLeader: { lastBackgroundCheck: Date | null } | undefined;

    let newName: string | undefined;
    if (name !== undefined) {
        const parsed = parseProgramName(name);
        if (!parsed.ok) return refuse("invalid", parsed.message);
        newName = parsed.name;
    }
    if (announceOnOpen !== undefined && typeof announceOnOpen !== "boolean") {
        return refuse("invalid", "announceOnOpen must be a boolean");
    }
    if (publiclyVisible !== undefined && typeof publiclyVisible !== "boolean") {
        return refuse("invalid", "publiclyVisible must be a boolean");
    }
    if (phase !== undefined && !Object.values(ProgramPhase).includes(phase)) {
        return refuse("invalid", "Invalid phase");
    }
    if (enrollmentStatus !== undefined && !Object.values(EnrollmentStatus).includes(enrollmentStatus)) {
        return refuse("invalid", "Invalid enrollmentStatus");
    }

    // Age range sanity — effective values (body overrides current) so a
    // one-sided edit can't leave minAge > maxAge.
    const effMinAge = minAge !== undefined ? minAge : currentProgram.minAge;
    const effMaxAge = maxAge !== undefined ? maxAge : currentProgram.maxAge;
    const ageErr = validateProgramAgeBounds(effMinAge, effMaxAge);
    if (ageErr) {
        return refuse("invalid", ageErr);
    }

    // maxParticipants: null = uncapped (allowed). Otherwise a positive int, and not
    // below current enrollment, which is counted under the Program lock below.
    if (maxParticipants !== undefined && maxParticipants !== null
        && (typeof maxParticipants !== "number" || !Number.isInteger(maxParticipants) || maxParticipants <= 0)) {
        return refuse("invalid", "maxParticipants must be a positive integer");
    }
    const newCap = typeof maxParticipants === "number" ? maxParticipants : null;

    if (patch.hasOwnProperty('leadMentorId')) {
        if (!patch.leadMentorId) {
            return refuse("invalid", "Program Leader is required");
        }
        leadMentorId = parseInt(String(patch.leadMentorId));
        if (isNaN(leadMentorId)) {
            return refuse("invalid", "Invalid Program Leader");
        }
        if (!actor.isBoardMember && leadMentorId !== currentProgram.leadMentorId) {
            return refuse("forbidden", "Forbidden: Only the Board can reassign Program Leaders");
        }
        const mentor = await prisma.person.findUnique({
            where: { id: leadMentorId },
            select: { dateOfBirth: true, isDeclaredAdult: true, householdId: true, lastBackgroundCheck: true, email: true },
        });
        if (!mentor) {
            return refuse("invalid", "Program Leader not found");
        }
        if (!isLeaderAgeEligible(mentor, today)) {
            return refuse("invalid", "Program Leader must be at least 23 years old");
        }
        const noEmail = leadMentorId !== currentProgram.leadMentorId ? leaderEmailRefusal(mentor) : null;
        if (noEmail) return refuse("invalid", noEmail);
        // Nobody names themself or their household as a program's leader (Ethics
        // Policy III.5). The edit form resends the current lead on every save, so
        // only a change is refused.
        if (leadMentorId !== currentProgram.leadMentorId && (
            leadMentorId === actor.id || await hasHouseholdConflict(prisma, actor.id, mentor.householdId)
        )) {
            await recordSelfGrantRefusal(prisma, {
                actorId: actor.id,
                affectedEntityId: leadMentorId,
                newData: { reason: "own_household", table: "Program", subject: { personId: leadMentorId, householdId: mentor.householdId }, attempted: { programId, leadMentorId } },
            });
            return refuse("forbidden", "Forbidden: You cannot make yourself or a member of your household a program lead");
        }
        if (leadMentorId !== currentProgram.leadMentorId) namedLeader = mentor;
    }

    // An ended program stays ended: no other phase, and enrollment never reopens.
    if (currentProgram.phase === 'FINISHED' && phase !== undefined && phase !== 'FINISHED') {
        return refuse("conflict", "This program has ended, so it can't return to an earlier phase.");
    }
    if (currentProgram.phase === 'FINISHED' && enrollmentStatus === 'OPEN' && currentProgram.enrollmentStatus !== 'OPEN') {
        return refuse("conflict", "This program has ended, so enrollment can't be opened.");
    }

    // Publish guards: transitioning to UPCOMING requires a lead mentor and
    // at least one scheduled event. Re-publishing a RUNNING or FINISHED
    // program is rejected — prevents silently resurrecting a terminal program.
    if (phase === 'UPCOMING' && currentProgram.phase !== 'UPCOMING') {
        if (currentProgram.phase === 'RUNNING' || currentProgram.phase === 'FINISHED') {
            return refuse("conflict", `Cannot publish a program that is already ${currentProgram.phase.toLowerCase()}.`);
        }
        const eventCount = await prisma.event.count({ where: { programId } });
        if (eventCount === 0) {
            return refuse("invalid", "Cannot publish a program without any scheduled events");
        }
    }

    // A run taking reservations opens or publishes only once its leader has saved the reminder schedule.
    const opens = (enrollmentStatus === 'OPEN' && currentProgram.enrollmentStatus !== 'OPEN')
        || (phase === 'UPCOMING' && currentProgram.phase !== 'UPCOMING');
    const effReservationsEnabled = reservation.data.reservationsEnabled ?? currentProgram.reservationsEnabled;
    const effRemindersSetAt = reservation.data.confirmationRemindersSetAt !== undefined
        ? reservation.data.confirmationRemindersSetAt
        : currentProgram.confirmationRemindersSetAt;
    if (opens && effReservationsEnabled && !effRemindersSetAt) {
        return refuse("conflict", REMINDERS_FIRST);
    }

    if (startAt !== undefined && !startAt) {
        return refuse("invalid", "Start date is required");
    }
    if (endAt !== undefined && !endAt) {
        return refuse("invalid", "End date is required");
    }
    const newStartAt = typeof startAt === "string" ? parseDateOnly(startAt) : undefined;
    const newEndAt = typeof endAt === "string" ? parseDateOnly(endAt) : undefined;
    if ((startAt !== undefined && typeof startAt !== "string") || (newStartAt && isNaN(newStartAt.getTime()))) {
        return refuse("invalid", "Invalid start date");
    }
    if ((endAt !== undefined && typeof endAt !== "string") || (newEndAt && isNaN(newEndAt.getTime()))) {
        return refuse("invalid", "Invalid end date");
    }
    // Effective values (body overrides current) so a one-sided edit can't invert the range.
    // Checked on a date change or a move into a live phase, so a program saved with inverted dates can still save other fields.
    const effStartAt = newStartAt ?? currentProgram.startAt;
    const effEndAt = newEndAt ?? currentProgram.endAt;
    const datesMoved = effStartAt.getTime() !== currentProgram.startAt.getTime() || effEndAt.getTime() !== currentProgram.endAt.getTime();
    const goesLive = (phase === 'UPCOMING' || phase === 'RUNNING') && phase !== currentProgram.phase;
    if ((datesMoved || goesLive) && effStartAt > effEndAt) {
        return refuse("invalid", "Start date must be on or before the end date");
    }
    // A program's leader marks it finished on or after its end date; before that, ending it is the Board's alone.
    if (phase === 'FINISHED' && currentProgram.phase !== 'FINISHED' && !actor.isBoardMember && currentProgram.endAt > today) {
        return refuse("forbidden", `Only the Board can end this program before its end date (${currentProgram.endAt.toISOString().slice(0, 10)}).`);
    }

    // Off-sale date: board-only. null follows the start date. An untouched
    // date still equal to the start date moves with it, unless the sale has
    // ended: then moving the start leaves the sale ended.
    const { offSaleAt } = patch;
    if (offSaleAt !== undefined && !actor.isBoardMember) {
        return refuse("forbidden", "Forbidden: Only the board can change the off-sale date");
    }
    if (offSaleAt != null && (typeof offSaleAt !== "string" || isNaN(parseDateOnly(offSaleAt)?.getTime() ?? NaN))) {
        return refuse("invalid", "Invalid off-sale date");
    }
    const saleEndedNow = isSaleEnded(currentProgram, today);
    const followsStart = currentProgram.offSaleAt == null
        || currentProgram.offSaleAt.getTime() === currentProgram.startAt.getTime();
    const newOffSaleAt = offSaleAt !== undefined
        ? parseDateOnly(offSaleAt)
        : !newStartAt || !followsStart ? undefined
        : saleEndedNow ? currentProgram.offSaleAt ?? currentProgram.startAt
        : newStartAt;
    // Only the board reopens an ended sale, by moving the off-sale date itself
    // later: that re-arms the sweep. Enrollment stays closed unless this save opens it.
    const rearmSale = actor.isBoardMember && saleEndedNow && offSaleAt !== undefined
        && !isSaleEnded({ startAt: newStartAt ?? currentProgram.startAt, offSaleAt: newOffSaleAt ?? null, saleEndedAt: null }, today);
    const opensEnrollment = enrollmentStatus === 'OPEN' && currentProgram.enrollmentStatus !== 'OPEN';
    if (opensEnrollment && saleEndedNow && !rearmSale) {
        return refuse("conflict", SALE_ENDED_REOPEN);
    }
    const effPhase = phase ?? currentProgram.phase;
    if (rearmSale && effPhase === 'FINISHED') {
        return refuse("conflict", "This program has ended, so its sale can't be reopened.");
    }
    // A program ends only once nothing is on sale: its sale has ended or enrollment is closed (saleState TRANSITIONS).
    const saleDatesAfterSave = {
        startAt: effStartAt,
        offSaleAt: newOffSaleAt !== undefined ? newOffSaleAt : currentProgram.offSaleAt,
        saleEndedAt: rearmSale ? null : currentProgram.saleEndedAt,
    };
    const saleAfterSave = classify({
        phase: currentProgram.phase,
        enrollmentStatus: enrollmentStatus ?? currentProgram.enrollmentStatus,
        ...saleDatesAfterSave,
    }, today);
    if (phase === 'FINISHED' && currentProgram.phase !== 'FINISHED' && saleAfterSave === 'ON_SALE') {
        return refuse("conflict", "This program is still on sale. Close enrollment or end the sale before ending the program.");
    }

    // Variant⟺price invariant: a program has a Shopify variant iff it
    // has a price on some tier — the capacity/oversell math assumes this
    // everywhere. Compute the post-PATCH EFFECTIVE values (current row + body
    // deltas, undefined = "field not touched") and reject both illegal
    // directions on the merged result: wiring a variant onto a price-null
    // program, and nulling both prices out from under an existing variant.
    // One check on the effective state covers both — guarding only one
    // direction is a false sense of safety.
    // A program made free drops its variants instead: nothing sells it.
    const judged = judgePriceEdit(currentProgram, patch, isSysAdminOrBoard);
    if (!judged.ok) return judged;
    const priceEdit = judged.edit;
    const priceChanged = priceEdit.memberPriceChanged || priceEdit.fullPriceChanged;
    // Shopify identifiers are sysadmin/board-only, so a non-privileged caller's
    // effective variant is always the current one regardless of what's in body.
    const newShopifyVariantId = (isSysAdminOrBoard && shopifyVariantId !== undefined)
        ? (shopifyVariantId || null)
        : undefined;
    const effShopifyVariantId = newShopifyVariantId !== undefined ? newShopifyVariantId
        : priceEdit.becomesFree ? null
        : currentProgram.shopifyVariantId;
    if (effShopifyVariantId && priceEdit.orgMemberPriceCents == null && priceEdit.nonOrgMemberPriceCents == null) {
        return refuse("invalid", "A program cannot have a Shopify variant without a price on at least one tier");
    }

    // Re-dating re-derives the membership year; a stated year is only supplied by the Board.
    const yearSupplied = patch.appliesToYear != null && patch.appliesToYear !== currentProgram.appliesToYear;
    let newAppliesToYear: number | undefined;
    if (datesMoved || yearSupplied) {
        const year = await resolveProgramYear({
            startAt: effStartAt,
            endAt: effEndAt,
            supplied: patch.appliesToYear,
            current: currentProgram,
            isBoardMember: actor.isBoardMember,
        });
        if (!year.ok) return year;
        if (year.appliesToYear !== currentProgram.appliesToYear) newAppliesToYear = year.appliesToYear;
    }
    // A leader already in place stays; only a new assignment meets the membership and
    // clearance requirements, measured at the start of the program's membership year.
    if (leadMentorId !== undefined && namedLeader) {
        const ineligible = await programLeaderIneligibility(leadMentorId, namedLeader, newAppliesToYear ?? currentProgram.appliesToYear);
        if (ineligible) return refuse("invalid", ineligible);
    }

    const updateData: Record<string, unknown> = {
        ...(newName !== undefined && programNameFields(newName)),
        ...(leadMentorId !== undefined && { leadMentorId }),
        ...(newStartAt !== undefined && { startAt: newStartAt }),
        ...(newEndAt !== undefined && { endAt: newEndAt }),
        ...(newAppliesToYear !== undefined && { appliesToYear: newAppliesToYear }),
        ...(newOffSaleAt !== undefined && { offSaleAt: newOffSaleAt }),
        ...(rearmSale && { saleEndedAt: null, unpaidClaimsNotifiedAt: null, productHiddenAt: null }),
        ...(orgMemberOnly !== undefined && { orgMemberOnly }),
        // publiclyVisible only has meaning for a members-only program. Recompute
        // it on the POST-PATCH effective state so neither flipping orgMemberOnly
        // off (leaving a stale publiclyVisible) nor setting publiclyVisible on a
        // public program can store the nonsense "public-but-publiclyVisible" row.
        ...((orgMemberOnly !== undefined || publiclyVisible !== undefined) && {
            publiclyVisible:
                (orgMemberOnly !== undefined ? orgMemberOnly : currentProgram.orgMemberOnly) &&
                (publiclyVisible !== undefined ? publiclyVisible : currentProgram.publiclyVisible),
        }),
        ...(announceOnOpen !== undefined && { announceOnOpen }),
        ...(phase !== undefined && { phase }),
        ...(enrollmentStatus !== undefined && { enrollmentStatus }),
        ...(minAge !== undefined && { minAge }),
        ...(maxAge !== undefined && { maxAge }),
        ...(maxParticipants !== undefined && { maxParticipants }),
        ...(leadMentorNotificationSettings !== undefined && { leadMentorNotificationSettings }),
        ...(priceEdit.memberPriceChanged && { orgMemberPriceCents: priceEdit.orgMemberPriceCents }),
        ...(priceEdit.fullPriceChanged && { nonOrgMemberPriceCents: priceEdit.nonOrgMemberPriceCents }),
        // Shopify identifiers are sysadmin/board-only — a lead mentor's PATCH can't
        // touch them (they can break checkout, so they stay off the lead surface).
        // Empty string clears the field. This is the manual repair path when there's
        // no live Shopify to sync against (local/testing).
        ...(isSysAdminOrBoard && shopifyProductId !== undefined && { shopifyProductId: shopifyProductId || null }),
        ...(newShopifyVariantId !== undefined && { shopifyVariantId: newShopifyVariantId }),
        // What was owed or in flight belongs to the old variant's stock, not the new one's.
        ...(newShopifyVariantId !== undefined && newShopifyVariantId !== currentProgram.shopifyVariantId && STOCK_BOOKKEEPING_RESET),
        // The product ids stay, so the products can still be taken off sale.
        ...(priceEdit.becomesFree && { shopifyVariantId: null, claimantShopifyVariantId: null, ...STOCK_BOOKKEEPING_RESET }),
        ...reservation.data,
    };

    const newLeader = leadMentorId !== undefined && leadMentorId !== currentProgram.leadMentorId ? leadMentorId : null;
    let lockedBefore: Program | null;
    let updatedProgram: Program;
    let emails: number[];
    try {
        ({ before: lockedBefore, after: updatedProgram, emails } = await prisma.$transaction(async (tx) => {
            // Locked so the audit's "before" is the row this update replaces. Program before
            // households, the order enrollment takes them in (changeProgramStockWith).
            await tx.$queryRaw`SELECT id FROM "Program" WHERE id = ${programId} FOR UPDATE`;
            if (newLeader !== null) {
                await lockLiveHouseholdsOf(tx, [newLeader]);
                await assertMayTakePosition(tx, newLeader);
            }
            const before = await tx.program.findUnique({ where: { id: programId } });
            // The refusals, re-arm and variant reset above were decided on the caller's read.
            if (before && decisionInputsDrifted(currentProgram, before)) {
                throw new ServiceError(409, "This program changed while you were editing. Reload and try again.");
            }
            // The off-sale date can arrive while this save waits for the lock.
            if (opensEnrollment && isSaleEnded(saleDatesAfterSave, await orgToday(new Date(), tx))) {
                throw new ServiceError(409, SALE_ENDED_REOPEN);
            }
            // Counted under the lock a reservation also takes.
            if (reservation.data.reservationsEnabled === false || reservation.deadlineMoved) {
                const reserved = await tx.programParticipant.count({ where: { programId, status: 'RESERVED' } });
                if (reservation.data.reservationsEnabled === false && reserved > 0) {
                    throw new ServiceError(409, `${reserved} place${reserved === 1 ? " is" : "s are"} reserved on this run. Reservations stay on until each is confirmed, declined, removed or released.`);
                }
                const newDeadline = reservation.data.confirmationDeadline;
                if (reservation.deadlineMoved && newDeadline === null && reserved > 0) {
                    throw new ServiceError(409, `${reserved} place${reserved === 1 ? " is" : "s are"} reserved on this run, so it keeps a confirmation deadline.`);
                }
                if (newDeadline && patch.acknowledgeDeadlineWarnings !== true) {
                    const warnings = deadlineMoveWarnings({
                        newDeadline,
                        today,
                        reservedCount: reserved,
                        reminderDays: reservation.data.confirmationReminderDays ?? currentProgram.confirmationReminderDays,
                        remindersSent: currentProgram.confirmationRemindersSent,
                    });
                    if (warnings.length > 0) throw new DeadlineWarnings(warnings);
                }
            }
            // Counted under the lock a claim also takes, so a cut and a claim cannot both pass on stale counts.
            if (newCap !== null) {
                const enrolled = await tx.programParticipant.count({ where: { programId, ...ENROLLED_PARTICIPANT } });
                if (newCap < enrolled) throw new ServiceError(400, `maxParticipants cannot be set below the current enrollment of ${enrolled}`);
            }
            if (priceChanged) {
                // A running sync creates store items at the price it read.
                if (syncClaimHeld(before?.shopifySyncStartedAt, new Date())) throw new ServiceError(409, SYNC_RUNNING);
                const held = await tx.programParticipant.count({ where: { programId, ...ENROLLED_PARTICIPANT } });
                if (held > 0 && heldPlacesLock(priceEdit)) throw new ServiceError(409, priceLockedMessage(held));
                if (held > 0 && priceEdit.opensToEveryone) {
                    const claimedFullPriceCents = fullPriceToSave(before ?? currentProgram);
                    const keeping = await tx.programParticipant.findMany({
                        where: { programId, ...ENROLLED_PARTICIPANT, claimedFullPriceCents: null },
                        select: { personId: true },
                    });
                    await tx.programParticipant.updateMany({
                        where: { programId, personId: { in: keeping.map((p) => p.personId) } },
                        data: { claimedFullPriceCents },
                    });
                    for (const { personId } of keeping) {
                        await recordAudit(tx, personActor(actor.id), {
                            action: 'EDIT',
                            tableName: 'ProgramParticipant',
                            affectedEntityId: personId,
                            secondaryAffectedEntity: programId,
                            oldData: { claimedFullPriceCents: null },
                            newData: { claimedFullPriceCents },
                        });
                    }
                }
            }
            const after = await tx.program.update({ where: { id: programId }, data: updateData });
            const audit = await recordAudit(tx, personActor(actor.id), {
                action: 'EDIT',
                tableName: 'Program',
                affectedEntityId: after.id,
                oldData: before ?? undefined,
                newData: after,
            });
            const leaderEmails = await enqueueLeaderChange(tx, after, (before ?? currentProgram).leadMentorId, after.leadMentorId, audit.id);
            return { before, after, emails: [...await flagEnrollmentsNoLongerFitting(tx, before ?? currentProgram, after), ...leaderEmails] };
        }));
    } catch (e) {
        if (e instanceof DeadlineWarnings) return refuse("acknowledge", e.message);
        if (e instanceof ServiceError) return refuse(e.status === 400 ? "invalid" : "conflict", e.message);
        if (isProgramNameTaken(e)) return refuse("conflict", PROGRAM_NAME_TAKEN);
        throw e;
    }

    await deliverOutbox(emails);

    // The post-commit checks compare against the row the update replaced, not the caller's earlier read.
    const before = lockedBefore ?? currentProgram;

    // Announce trigger — transition rule, once-per-lifetime claim, audit row,
    // and fire-without-await all live in the helper. Never throws.
    await maybeAnnounceOnOpen({
        programId: updatedProgram.id,
        before,
        after: updatedProgram,
        actorId: actor.id,
    });

    // Cap edits move public stock by the cap change, until the sale has ended.
    // Only fires when the program already has Shopify checkout wired up;
    // creation and sync-shopify set the initial stock themselves.
    let warning: string | undefined;
    const oldMax = before.maxParticipants;
    const newMax = updatedProgram.maxParticipants;
    const hasShopifyVariant = !!updatedProgram.shopifyVariantId;

    if (rearmSale && hasShopifyVariant && newMax !== null) {
        // Changes skipped while the sale was ended are lost to a relative push;
        // set the absolute stock instead: capacity minus seats Shopify counts
        // as taken. Not clamped: an overfilled program keeps its shortfall owed.
        if (!(await setProgramInventory(updatedProgram, async (db) => newMax - await countStockTakenSeats(programId, db), "re-arm"))) {
            warning = "Program updated, but setting the Shopify inventory failed. Capacity may be out of sync — check System Status > Link Status.";
        }
    } else if (oldMax !== newMax && hasShopifyVariant) {
        if (oldMax !== null && newMax !== null) {
            // After the sale ends a cut still goes through; a raise does not.
            const delta = saleStockDelta(updatedProgram, newMax - oldMax, today);
            if (delta !== 0 && !(await adjustProgramInventory(updatedProgram, delta, "capacity-edit", { inRequest: true }))) {
                warning = "Program updated, but the Shopify inventory adjustment failed. Capacity may be out of sync — check System Status > Link Status.";
            }
        } else if (!isSaleEnded(updatedProgram, today)) {
            // Null transition (capped <-> uncapped): a relative adjust can't express
            // "start/stop tracking inventory" — that needs an inventory_management
            // flip on the variant, which is not attempted here.
            logger.warn(`[SHOPIFY] Program ${updatedProgram.id} maxParticipants transitioned ${oldMax} -> ${newMax} (capped/uncapped); inventory not adjusted automatically.`);
            warning = "Capacity changed between capped and uncapped. Shopify inventory was not updated automatically — run Sync to Shopify or edit inventory directly in Shopify.";
        }
    }

    // Both Shopify variants carry the full price (members pay via a discount code),
    // so only a full-price change is pushed. The member price is never sent to the
    // store: a cleared or $0 full price is reported to admins and Shopify keeps its
    // old price. Only admin/board can change prices.
    const newBase = updatedProgram.nonOrgMemberPriceCents;
    if (newBase !== before.nonOrgMemberPriceCents) {
        const ok = await syncProgramPrice(updatedProgram, newBase);
        if (!ok) {
            const priceWarning = "Program saved, but the Shopify price is out of date — the sysadmin list has been emailed. Set the price by hand in Shopify on both the public and reserved-seat products.";
            warning = warning ? `${warning} ${priceWarning}` : priceWarning;
        }
    }

    // The daily sweep retries a hide that fails here.
    if (priceEdit.becomesFree && !(await hideBothProducts(updatedProgram, new Date())).confirmed) {
        const hideWarning = "Program saved as free, but the store may still be selling it — the sysadmin list has been emailed. The app tries again on its next daily run.";
        warning = warning ? `${warning} ${hideWarning}` : hideWarning;
    }

    // The sweep hid the public product; reopening never re-lists it (automatic changes only reduce visibility).
    const notice = rearmSale && before.productHiddenAt
        ? "Sale reopened. The public store product stays hidden: re-list it in Shopify by hand if it should sell again."
        : undefined;
    if (newLeader !== null) await openPersonAgreementOnEngage(newLeader);
    return { ok: true, program: updatedProgram, warning, notice };
}

/** A deadline edit's warnings, each a sentence, waiting for the editor to confirm them. */
class DeadlineWarnings extends Error {
    constructor(warnings: readonly string[]) {
        super(warnings.join(" "));
        this.name = "DeadlineWarnings";
    }
}

type ReservationData = {
    reservationsEnabled?: boolean;
    ongoing?: boolean;
    confirmationDeadline?: Date | null;
    confirmationReminderDays?: number[];
    confirmationRemindersSetAt?: Date | null;
    confirmationRemindersSent?: number[];
};

type ReservationPatch =
    | { ok: true; data: ReservationData; deadlineMoved: boolean }
    | { ok: false; refusal: ProgramRefusal; message: string };

/**
 * The reservation settings a patch changes. The switch, the deadline and the
 * ongoing checkbox are the Board's or a sysadmin's; the reminder schedule is also
 * the leader's. A form that resends a stored value unchanged is not refused.
 * Saving the schedule marks it set; changing it or moving the deadline resets the
 * reminders sent to the days already past, so reminders count back from the
 * current settings and a day before today is not sent late.
 */
function parseReservationPatch(patch: ProgramPatch, current: Program, isSysAdminOrBoard: boolean, today: Date): ReservationPatch {
    const data: ReservationData = {};
    const boardOnly = (field: string) => refuse("forbidden", `Forbidden: Only the Board can change ${field}`);

    if (patch.reservationsEnabled !== undefined) {
        if (typeof patch.reservationsEnabled !== "boolean") return refuse("invalid", "reservationsEnabled must be a boolean");
        if (patch.reservationsEnabled !== current.reservationsEnabled) {
            if (!isSysAdminOrBoard) return boardOnly("whether a run takes reservations");
            data.reservationsEnabled = patch.reservationsEnabled;
        }
    }
    if (patch.ongoing !== undefined) {
        if (typeof patch.ongoing !== "boolean") return refuse("invalid", "ongoing must be a boolean");
        if (patch.ongoing !== current.ongoing) {
            if (!isSysAdminOrBoard) return boardOnly("whether a run is ongoing");
            data.ongoing = patch.ongoing;
        }
    }
    let deadlineMoved = false;
    if (patch.confirmationDeadline !== undefined) {
        const raw = patch.confirmationDeadline;
        if (raw !== null && (typeof raw !== "string" || isNaN(parseDateOnly(raw)?.getTime() ?? NaN))) return refuse("invalid", "Invalid confirmation deadline");
        const deadline = parseDateOnly(raw);
        if ((deadline?.getTime() ?? null) !== (current.confirmationDeadline?.getTime() ?? null)) {
            if (!isSysAdminOrBoard) return boardOnly("the confirmation deadline");
            data.confirmationDeadline = deadline;
            data.confirmationRemindersSent = [];
            deadlineMoved = true;
        }
    }
    if (patch.confirmationReminderDays !== undefined) {
        const parsed = parseReminderDays(patch.confirmationReminderDays);
        if (!parsed.ok) return refuse("invalid", parsed.message);
        data.confirmationRemindersSetAt = new Date();
        if (String(parsed.days) !== String(current.confirmationReminderDays)) {
            data.confirmationReminderDays = parsed.days;
            data.confirmationRemindersSent = [];
        }
    }
    if (data.confirmationRemindersSent !== undefined) {
        const days = data.confirmationReminderDays ?? current.confirmationReminderDays;
        const deadline = data.confirmationDeadline !== undefined ? data.confirmationDeadline : current.confirmationDeadline;
        // Under an unchanged deadline a day already sent keeps its date, so it stays sent.
        const stillSent = deadlineMoved ? [] : current.confirmationRemindersSent.filter((d) => days.includes(d));
        data.confirmationRemindersSent = [...new Set([...stillSent, ...passedReminderDays(deadline, days, today)])].sort((a, b) => b - a);
    }
    return { ok: true, data, deadlineMoved };
}

/** Whether a field the pre-lock refusals, re-arm or variant reset read differs between two reads of a program. */
function decisionInputsDrifted(read: Program, locked: Program): boolean {
    const time = (d: Date | null | undefined) => d?.getTime() ?? null;
    return read.phase !== locked.phase
        || read.enrollmentStatus !== locked.enrollmentStatus
        || read.shopifyVariantId !== locked.shopifyVariantId
        || read.orgMemberOnly !== locked.orgMemberOnly
        || read.orgMemberPriceCents !== locked.orgMemberPriceCents
        || read.nonOrgMemberPriceCents !== locked.nonOrgMemberPriceCents
        || read.reservationsEnabled !== locked.reservationsEnabled
        || time(read.confirmationRemindersSetAt) !== time(locked.confirmationRemindersSetAt)
        || time(read.confirmationDeadline) !== time(locked.confirmationDeadline)
        || String(read.confirmationReminderDays) !== String(locked.confirmationReminderDays)
        || String(read.confirmationRemindersSent) !== String(locked.confirmationRemindersSent)
        || time(read.startAt) !== time(locked.startAt)
        || time(read.endAt) !== time(locked.endAt)
        || time(read.offSaleAt) !== time(locked.offSaleAt)
        || time(read.saleEndedAt) !== time(locked.saleEndedAt);
}

// A start-date or age-bound edit can leave enrolled people outside the program's
// ages (measured at the start date). The Board is told who; enrollments are
// never changed. Only people who fitted before the edit are named, so a re-save
// doesn't repeat old news. Written in the edit's transaction; returns the outbox ids.
async function flagEnrollmentsNoLongerFitting(tx: TxClient, before: Program, after: Program): Promise<number[]> {
    if (before.minAge === after.minAge && before.maxAge === after.maxAge && before.startAt.getTime() === after.startAt.getTime()) return [];
    const rule = (p: Program) => ({ minAge: p.minAge, maxAge: p.maxAge, asOf: p.startAt });
    const enrolled = await tx.programParticipant.findMany({
        where: { programId: after.id, ...ENROLLED_PARTICIPANT },
        select: { status: true, person: { select: { name: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true } } },
    });
    const misfits = enrolled.flatMap(({ status, person }) => {
        const now = checkProgramAge(person, rule(after));
        return !now.ok && checkProgramAge(person, rule(before)).ok ? [{ name: person.name, status, label: now.label }] : [];
    });
    if (misfits.length === 0) return [];

    return [await enqueueToList(tx, "board", "board.programAgeMisfit", {
        programName: after.name,
        count: String(misfits.length),
        people: misfits.map(m => `${m.name ?? "Unnamed"}: ${m.label} (${m.status === "ACTIVE" ? "paid" : m.status === "RESERVED" ? "reserved" : "not paid yet"})`).join("\n"),
        actionLink: `${config.baseUrl()}/program-ops/programs/${after.id}`,
    })];
}
