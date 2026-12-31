import { parseDateOnly } from "@/lib/time";
import type { EnrollmentStatus, Program, ProgramPhase } from "@/generated/prisma/client";
import { validateProgramAgeBounds } from "@/lib/programAge";
import { membershipYearLabel, programYearsTouched } from "@/lib/programYear";
import { programNameFields } from "@/lib/programs/nameKey";
import { judgePriceEdit, type PriceEdit } from "@/lib/programs/priceEdit";
import { deadlineMoveWarnings, parseReminderDays, passedReminderDays, REMINDERS_FIRST } from "@/lib/programs/reservationRules";
import { classify, isSaleEnded, saleStockDelta } from "@/lib/programs/saleState";

// Records, so a value added to either enum fails the type check until it is listed here.
const PHASES: string[] = Object.keys({ PLANNING: true, UPCOMING: true, RUNNING: true, FINISHED: true } satisfies Record<ProgramPhase, true>);
const ENROLLMENT_STATUSES: string[] = Object.keys({ OPEN: true, CLOSED: true } satisfies Record<EnrollmentStatus, true>);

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

/** A save turned down, before anything is written. */
export type Refused = { ok: false; refusal: ProgramRefusal; message: string };

export const refuse = (refusal: ProgramRefusal, message: string) => ({ ok: false as const, refusal, message });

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
    | Refused;

export const SALE_ENDED_REOPEN = "Sales for this program have ended. To reopen enrollment, move the off-sale date later.";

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
    | Refused;

/**
 * The reservation settings a patch changes. The switch, the deadline and the
 * ongoing checkbox are the Board's or a sysadmin's; the reminder schedule is also
 * the leader's. A form that resends a stored value unchanged is not refused.
 * Saving the schedule marks it set; changing it or moving the deadline resets the
 * reminders sent to the days already past, so reminders count back from the
 * current settings and a day before today is not sent late.
 */
export function parseReservationPatch(patch: ProgramPatch, current: Program, isSysAdminOrBoard: boolean, today: Date, now: Date): ReservationPatch {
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
        data.confirmationRemindersSetAt = now;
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
export function decisionInputsDrifted(read: Program, locked: Program): boolean {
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

export const YEAR_FROM_THE_BOARD = "These dates cross the membership year boundary, so the program's membership year comes from its budget approval. Ask the Board to set it.";

export type ProgramYearInput = {
    startAt: Date;
    endAt: Date;
    supplied: unknown;
    current: { appliesToYear: number; startAt: Date; endAt: Date } | null;
    isBoardMember: boolean;
};

/**
 * The membership year a program with these dates runs in. Derived when the
 * dates fall inside one year; otherwise the supplied year, or a still-valid
 * stated one, must be one the dates touch. A current year counts as stated only
 * when the current dates already crossed; a derived year is never carried into
 * a crossing. Only a Board member supplies or changes a stated year, because it
 * is copied from the Board's budget approval.
 */
export function judgeProgramYear(boundary: Date, { startAt, endAt, supplied, current, isBoardMember }: ProgramYearInput): ProgramYearResult {
    const years = programYearsTouched(boundary, startAt, endAt);
    if (years.length === 1) return { ok: true, appliesToYear: years[0] };

    const askTheBoard = refuse("forbidden", YEAR_FROM_THE_BOARD);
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

/** The name, cap and leader a patch asks for, once each field has its shape and the actor may change the leader. */
export function judgeFields(
    patch: ProgramPatch, current: Program, isBoardMember: boolean,
): { ok: true; newName: string | undefined; newCap: number | null; leadMentorId: number | undefined } | Refused {
    const { name, announceOnOpen, publiclyVisible, phase, enrollmentStatus, minAge, maxAge, maxParticipants } = patch;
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
    if (phase !== undefined && !PHASES.includes(phase)) {
        return refuse("invalid", "Invalid phase");
    }
    if (enrollmentStatus !== undefined && !ENROLLMENT_STATUSES.includes(enrollmentStatus)) {
        return refuse("invalid", "Invalid enrollmentStatus");
    }

    // Age range sanity — effective values (body overrides current) so a
    // one-sided edit can't leave minAge > maxAge.
    const effMinAge = minAge !== undefined ? minAge : current.minAge;
    const effMaxAge = maxAge !== undefined ? maxAge : current.maxAge;
    const ageErr = validateProgramAgeBounds(effMinAge, effMaxAge);
    if (ageErr) {
        return refuse("invalid", ageErr);
    }

    // maxParticipants: null = uncapped (allowed). Otherwise a positive int, and not
    // below current enrollment, which the caller counts under the Program lock.
    if (maxParticipants !== undefined && maxParticipants !== null
        && (typeof maxParticipants !== "number" || !Number.isInteger(maxParticipants) || maxParticipants <= 0)) {
        return refuse("invalid", "maxParticipants must be a positive integer");
    }
    const newCap = typeof maxParticipants === "number" ? maxParticipants : null;

    let leadMentorId: number | undefined;
    if (patch.hasOwnProperty('leadMentorId')) {
        if (!patch.leadMentorId) {
            return refuse("invalid", "Program Leader is required");
        }
        leadMentorId = parseInt(String(patch.leadMentorId));
        if (isNaN(leadMentorId)) {
            return refuse("invalid", "Invalid Program Leader");
        }
        if (!isBoardMember && leadMentorId !== current.leadMentorId) {
            return refuse("forbidden", "Forbidden: Only the Board can reassign Program Leaders");
        }
    }
    return { ok: true, newName, newCap, leadMentorId };
}

/** Whether this save moves the program to UPCOMING. */
export const publishes = (current: Pick<Program, "phase">, patch: ProgramPatch) => patch.phase === 'UPCOMING' && current.phase !== 'UPCOMING';

/** Whether this save opens enrollment that is closed. */
const opensEnrollmentOf = (current: Pick<Program, "enrollmentStatus">, patch: ProgramPatch) => patch.enrollmentStatus === 'OPEN' && current.enrollmentStatus !== 'OPEN';

/** Why the program can't move to the phase or enrollment state asked for, whatever its schedule; null when it can. */
export function judgePhase(current: Pick<Program, "phase" | "enrollmentStatus">, patch: ProgramPatch): Refused | null {
    const { phase } = patch;
    // An ended program stays ended: no other phase, and enrollment never reopens.
    if (current.phase === 'FINISHED' && phase !== undefined && phase !== 'FINISHED') {
        return refuse("conflict", "This program has ended, so it can't return to an earlier phase.");
    }
    if (current.phase === 'FINISHED' && opensEnrollmentOf(current, patch)) {
        return refuse("conflict", "This program has ended, so enrollment can't be opened.");
    }

    // Re-publishing a running or finished program would silently resurrect it.
    if (publishes(current, patch) && (current.phase === 'RUNNING' || current.phase === 'FINISHED')) {
        return refuse("conflict", `Cannot publish a program that is already ${current.phase.toLowerCase()}.`);
    }
    return null;
}

/** The dates and sale state a save leaves. */
export type ScheduleEdit = {
    startAt: Date;
    endAt: Date;
    /** Set only when this save changes them. */
    newStartAt: Date | null | undefined;
    newEndAt: Date | null | undefined;
    newOffSaleAt: Date | null | undefined;
    datesMoved: boolean;
    /** The Board reopens an ended sale by moving its off-sale date later. */
    rearmSale: boolean;
    opensEnrollment: boolean;
    saleDates: { startAt: Date; offSaleAt: Date | null; saleEndedAt: Date | null };
};

/** Judges the opening, the dates, the end of the program and its sale, as one save leaves them. */
export function judgeSchedule(
    current: Program, patch: ProgramPatch, reservation: ReservationData, isBoardMember: boolean, today: Date,
): { ok: true; edit: ScheduleEdit } | Refused {
    const { startAt, endAt, offSaleAt, phase, enrollmentStatus } = patch;
    // A run taking reservations opens or publishes only once its leader has saved the reminder schedule.
    const opensEnrollment = opensEnrollmentOf(current, patch);
    const opens = opensEnrollment || publishes(current, patch);
    const effReservationsEnabled = reservation.reservationsEnabled ?? current.reservationsEnabled;
    const effRemindersSetAt = reservation.confirmationRemindersSetAt !== undefined
        ? reservation.confirmationRemindersSetAt
        : current.confirmationRemindersSetAt;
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
    const effStartAt = newStartAt ?? current.startAt;
    const effEndAt = newEndAt ?? current.endAt;
    const datesMoved = effStartAt.getTime() !== current.startAt.getTime() || effEndAt.getTime() !== current.endAt.getTime();
    const goesLive = (phase === 'UPCOMING' || phase === 'RUNNING') && phase !== current.phase;
    if ((datesMoved || goesLive) && effStartAt > effEndAt) {
        return refuse("invalid", "Start date must be on or before the end date");
    }
    // A program's leader marks it finished on or after its end date; before that, ending it is the Board's alone.
    if (phase === 'FINISHED' && current.phase !== 'FINISHED' && !isBoardMember && current.endAt > today) {
        return refuse("forbidden", `Only the Board can end this program before its end date (${current.endAt.toISOString().slice(0, 10)}).`);
    }

    // Off-sale date: board-only. null follows the start date. An untouched
    // date still equal to the start date moves with it, unless the sale has
    // ended: then moving the start leaves the sale ended.
    if (offSaleAt !== undefined && !isBoardMember) {
        return refuse("forbidden", "Forbidden: Only the board can change the off-sale date");
    }
    if (offSaleAt != null && (typeof offSaleAt !== "string" || isNaN(parseDateOnly(offSaleAt)?.getTime() ?? NaN))) {
        return refuse("invalid", "Invalid off-sale date");
    }
    const saleEndedNow = isSaleEnded(current, today);
    const followsStart = current.offSaleAt == null
        || current.offSaleAt.getTime() === current.startAt.getTime();
    const newOffSaleAt = offSaleAt !== undefined
        ? parseDateOnly(offSaleAt)
        : !newStartAt || !followsStart ? undefined
        : saleEndedNow ? current.offSaleAt ?? current.startAt
        : newStartAt;
    // Only the board reopens an ended sale, by moving the off-sale date itself
    // later: that re-arms the sweep. Enrollment stays closed unless this save opens it.
    const rearmSale = isBoardMember && saleEndedNow && offSaleAt !== undefined
        && !isSaleEnded({ startAt: newStartAt ?? current.startAt, offSaleAt: newOffSaleAt ?? null, saleEndedAt: null }, today);
    if (opensEnrollment && saleEndedNow && !rearmSale) {
        return refuse("conflict", SALE_ENDED_REOPEN);
    }
    const effPhase = phase ?? current.phase;
    if (rearmSale && effPhase === 'FINISHED') {
        return refuse("conflict", "This program has ended, so its sale can't be reopened.");
    }
    // A program ends only once nothing is on sale: its sale has ended or enrollment is closed (saleState TRANSITIONS).
    const saleDatesAfterSave = {
        startAt: effStartAt,
        offSaleAt: newOffSaleAt !== undefined ? newOffSaleAt : current.offSaleAt,
        saleEndedAt: rearmSale ? null : current.saleEndedAt,
    };
    const saleAfterSave = classify({
        phase: current.phase,
        enrollmentStatus: enrollmentStatus ?? current.enrollmentStatus,
        ...saleDatesAfterSave,
    }, today);
    if (phase === 'FINISHED' && current.phase !== 'FINISHED' && saleAfterSave === 'ON_SALE') {
        return refuse("conflict", "This program is still on sale. Close enrollment or end the sale before ending the program.");
    }
    return {
        ok: true,
        edit: { startAt: effStartAt, endAt: effEndAt, newStartAt, newEndAt, newOffSaleAt, datesMoved, rearmSale, opensEnrollment, saleDates: saleDatesAfterSave },
    };
}

/** The prices and store variant a save leaves. */
export type StoreEdit = {
    priceEdit: PriceEdit;
    /** Set only when this save changes it. */
    newShopifyVariantId: string | null | undefined;
    /** What was owed or in flight belongs to the old variant's stock, so its bookkeeping starts again. */
    resetsStockBookkeeping: boolean;
};

export function judgeStoreEdit(current: Program, patch: ProgramPatch, isSysAdminOrBoard: boolean): { ok: true; edit: StoreEdit } | Refused {
    // Variant⟺price invariant: a program has a Shopify variant iff it
    // has a price on some tier — the capacity/oversell math assumes this
    // everywhere. Compute the post-PATCH EFFECTIVE values (current row + body
    // deltas, undefined = "field not touched") and reject both illegal
    // directions on the merged result: wiring a variant onto a price-null
    // program, and nulling both prices out from under an existing variant.
    // One check on the effective state covers both — guarding only one
    // direction is a false sense of safety.
    // A program made free drops its variants instead: nothing sells it.
    const judged = judgePriceEdit(current, patch, isSysAdminOrBoard);
    if (!judged.ok) return judged;
    const priceEdit = judged.edit;
    // Shopify identifiers are sysadmin/board-only, so a non-privileged caller's
    // effective variant is always the current one regardless of what's in body.
    const newShopifyVariantId = (isSysAdminOrBoard && patch.shopifyVariantId !== undefined)
        ? (patch.shopifyVariantId || null)
        : undefined;
    const effShopifyVariantId = newShopifyVariantId !== undefined ? newShopifyVariantId
        : priceEdit.becomesFree ? null
        : current.shopifyVariantId;
    if (effShopifyVariantId && priceEdit.orgMemberPriceCents == null && priceEdit.nonOrgMemberPriceCents == null) {
        return refuse("invalid", "A program cannot have a Shopify variant without a price on at least one tier");
    }
    const resetsStockBookkeeping = priceEdit.becomesFree || (newShopifyVariantId !== undefined && newShopifyVariantId !== current.shopifyVariantId);
    return { ok: true, edit: { priceEdit, newShopifyVariantId, resetsStockBookkeeping } };
}

/** The columns the save writes, apart from the stock bookkeeping a variant change resets. */
export function programChanges(input: {
    current: Program;
    patch: ProgramPatch;
    newName: string | undefined;
    leadMentorId: number | undefined;
    newAppliesToYear: number | undefined;
    schedule: ScheduleEdit;
    store: StoreEdit;
    reservation: ReservationData;
    isSysAdminOrBoard: boolean;
}): Record<string, unknown> {
    const { current, patch, newName, leadMentorId, newAppliesToYear, reservation, isSysAdminOrBoard } = input;
    const { newStartAt, newEndAt, newOffSaleAt, rearmSale } = input.schedule;
    const { priceEdit, newShopifyVariantId } = input.store;
    const { orgMemberOnly, publiclyVisible, announceOnOpen, phase, enrollmentStatus, minAge, maxAge, maxParticipants, leadMentorNotificationSettings, shopifyProductId } = patch;
    return {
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
                (orgMemberOnly !== undefined ? orgMemberOnly : current.orgMemberOnly) &&
                (publiclyVisible !== undefined ? publiclyVisible : current.publiclyVisible),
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
        // The product ids stay, so the products can still be taken off sale.
        ...(priceEdit.becomesFree && { shopifyVariantId: null, claimantShopifyVariantId: null }),
        ...reservation,
    };
}

/** Why a reservation edit can't land on a run with `reserved` places held, or the warnings its editor has yet to confirm. */
export function judgeReservedPlaces(
    current: Program, { data, deadlineMoved }: { data: ReservationData; deadlineMoved: boolean }, reserved: number, acknowledged: boolean, today: Date,
): Refused | null {
    const held = `${reserved} place${reserved === 1 ? " is" : "s are"} reserved on this run`;
    if (data.reservationsEnabled === false && reserved > 0) {
        return refuse("conflict", `${held}. Reservations stay on until each is confirmed, declined, removed or released.`);
    }
    const newDeadline = data.confirmationDeadline;
    if (deadlineMoved && newDeadline === null && reserved > 0) return refuse("conflict", `${held}, so it keeps a confirmation deadline.`);
    if (!newDeadline || acknowledged) return null;
    const warnings = deadlineMoveWarnings({
        newDeadline,
        today,
        reservedCount: reserved,
        reminderDays: data.confirmationReminderDays ?? current.confirmationReminderDays,
        remindersSent: current.confirmationRemindersSent,
    });
    return warnings.length > 0 ? refuse("acknowledge", warnings.join(" ")) : null;
}

/** What a saved edit does to the store's stock of a program; null for nothing. */
export type StockChange =
    /** The absolute stock: capacity less the places the store counts as taken. */
    | { kind: "set"; capacity: number }
    | { kind: "adjust"; delta: number }
    /** Capped to uncapped or back: the store would have to start or stop tracking inventory, which the app does not do. */
    | { kind: "tracking-changed" };

export function capacityStockChange(before: Program, after: Program, rearmSale: boolean, today: Date): StockChange | null {
    if (!after.shopifyVariantId) return null;
    const oldMax = before.maxParticipants;
    const newMax = after.maxParticipants;
    // Changes skipped while the sale was ended are lost to a relative push, so a reopened sale sets the stock.
    // Not clamped: an overfilled program keeps its shortfall owed.
    if (rearmSale && newMax !== null) return { kind: "set", capacity: newMax };
    if (oldMax === newMax) return null;
    if (oldMax === null || newMax === null) return isSaleEnded(after, today) ? null : { kind: "tracking-changed" };
    // After the sale ends a cut still goes through; a raise does not.
    const delta = saleStockDelta(after, newMax - oldMax, today);
    return delta === 0 ? null : { kind: "adjust", delta };
}
