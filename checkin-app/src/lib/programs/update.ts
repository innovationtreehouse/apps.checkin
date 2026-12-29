import { logger } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { maybeAnnounceOnOpen } from "@/lib/programAnnounce";
import { enqueueLeaderChange } from "@/lib/changeNotices";
import { adjustProgramInventory, setProgramInventory, STOCK_BOOKKEEPING_RESET, syncProgramPrice } from "@/lib/shopify/stock";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { isLeaderAgeEligible, checkProgramAge } from "@/lib/programAge";
import { recordSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { deliverOutbox, enqueueToList } from "@/lib/emailOutbox";
import type { TxClient } from "@/lib/db-client";
import { config } from "@/lib/config";
import { orgToday } from "@/lib/appSettings";
import { leaderEmailRefusal, programLeaderIneligibility } from "@/lib/programs/leaderEligibility";
import { isSaleEnded } from "@/lib/programs/saleState";
import { heldPlacesLock, priceLockedMessage } from "@/lib/programs/priceEdit";
import { hideBothProducts } from "@/lib/programs/saleSweep";
import { syncClaimHeld, SYNC_RUNNING } from "@/lib/programs/syncClaim";
import { fullPriceToSave } from "@/lib/programCheckout";
import { countStockTakenSeats } from "@/lib/program/capacity";
import type { Program } from "@/generated/prisma/client";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { ServiceError } from "@checkin/component-kit";
import { isProgramNameTaken, PROGRAM_NAME_TAKEN } from "@/lib/programs/nameKey";
import { personActor, recordAudit } from "@/lib/auditActor";
import { assertMayTakePosition } from "@/lib/person/positionEligibility";
import { openPersonAgreementOnEngage } from "@/lib/membership/personAgreementTriggers";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/roleChecks";
import {
    capacityStockChange, decisionInputsDrifted, judgeFields, judgePhase, judgeProgramYear, judgeReservedPlaces, judgeSchedule, judgeStoreEdit,
    parseReservationPatch, programChanges, publishes, refuse, SALE_ENDED_REOPEN,
    type ProgramPatch, type ProgramYearInput, type ProgramYearResult, type Refused,
} from "@/lib/programs/rules/programEdit";

export { parseProgramName, PROGRAM_NAME_MAX } from "@/lib/programs/rules/programEdit";
export type { ProgramPatch, ProgramRefusal, ProgramYearResult } from "@/lib/programs/rules/programEdit";

export interface ProgramEditor {
    id: number;
    isSysadmin: boolean;
    isBoardMember: boolean;
}

export type ProgramEditAccess =
    | { ok: true; program: Program }
    | Refused;

export type ProgramUpdateResult =
    | {
        ok: true;
        program: Program;
        /** A Shopify stock or price sync that did not land; the save stands. */
        warning?: string;
        /** The sale reopened but the public product stays hidden. */
        notice?: string;
    }
    | Refused;

/** The membership year a program with these dates runs in, by the Board's year boundary (see judgeProgramYear). */
export async function resolveProgramYear(input: ProgramYearInput): Promise<ProgramYearResult> {
    const { supplied } = input;
    if (supplied != null && !Number.isInteger(supplied)) {
        return refuse("invalid", "appliesToYear must be a whole year");
    }
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const boundary = settings?.orgMembershipYearBoundary;
    if (!boundary) {
        return refuse("invalid", "Set the membership year boundary in Board settings before creating or re-dating a program.");
    }
    return judgeProgramYear(boundary, input);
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

/**
 * Apply an edit to a program the actor may edit (see authorizeProgramEdit),
 * then propagate it: audit row, age re-check board email, announce-on-open,
 * Shopify stock and price.
 */
export async function updateProgram(currentProgram: Program, patch: ProgramPatch, actor: ProgramEditor): Promise<ProgramUpdateResult> {
    const programId = currentProgram.id;
    const isSysAdminOrBoard = hasAnyRole(actor, SYSADMIN_OR_BOARD);
    const today = await orgToday();

    const reservation = parseReservationPatch(patch, currentProgram, isSysAdminOrBoard, today, new Date());
    if (!reservation.ok) return reservation;
    const fields = judgeFields(patch, currentProgram, actor.isBoardMember);
    if (!fields.ok) return fields;
    const { newName, newCap, leadMentorId } = fields;

    let namedLeader: { lastBackgroundCheck: Date | null } | undefined;
    if (leadMentorId !== undefined) {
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

    const phaseRefusal = judgePhase(currentProgram, patch);
    if (phaseRefusal) return phaseRefusal;
    if (publishes(currentProgram, patch)) {
        const eventCount = await prisma.event.count({ where: { programId } });
        if (eventCount === 0) {
            return refuse("invalid", "Cannot publish a program without any scheduled events");
        }
    }

    const scheduled = judgeSchedule(currentProgram, patch, reservation.data, actor.isBoardMember, today);
    if (!scheduled.ok) return scheduled;
    const { datesMoved, rearmSale, opensEnrollment, saleDates } = scheduled.edit;

    const store = judgeStoreEdit(currentProgram, patch, isSysAdminOrBoard);
    if (!store.ok) return store;
    const { priceEdit } = store.edit;
    const priceChanged = priceEdit.memberPriceChanged || priceEdit.fullPriceChanged;

    // Re-dating re-derives the membership year; a stated year is only supplied by the Board.
    const yearSupplied = patch.appliesToYear != null && patch.appliesToYear !== currentProgram.appliesToYear;
    let newAppliesToYear: number | undefined;
    if (datesMoved || yearSupplied) {
        const year = await resolveProgramYear({
            startAt: scheduled.edit.startAt,
            endAt: scheduled.edit.endAt,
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

    const updateData = {
        ...programChanges({
            current: currentProgram, patch, newName, leadMentorId, newAppliesToYear, schedule: scheduled.edit, store: store.edit,
            reservation: reservation.data, isSysAdminOrBoard,
        }),
        ...(store.edit.resetsStockBookkeeping && STOCK_BOOKKEEPING_RESET),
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
            if (opensEnrollment && isSaleEnded(saleDates, await orgToday(new Date(), tx))) {
                throw new ServiceError(409, SALE_ENDED_REOPEN);
            }
            // Counted under the lock a reservation also takes.
            if (reservation.data.reservationsEnabled === false || reservation.deadlineMoved) {
                const reserved = await tx.programParticipant.count({ where: { programId, status: 'RESERVED' } });
                const refused = judgeReservedPlaces(currentProgram, reservation, reserved, patch.acknowledgeDeadlineWarnings === true, today);
                if (refused) throw new EditRefused(refused);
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
        if (e instanceof EditRefused) return e.refused;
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
    const stock = capacityStockChange(before, updatedProgram, rearmSale, today);
    if (stock?.kind === "set") {
        const { capacity } = stock;
        if (!(await setProgramInventory(updatedProgram, async (db) => capacity - await countStockTakenSeats(programId, db), "re-arm"))) {
            warning = "Program updated, but setting the Shopify inventory failed. Capacity may be out of sync — check System Status > Link Status.";
        }
    } else if (stock?.kind === "adjust") {
        if (!(await adjustProgramInventory(updatedProgram, stock.delta, "capacity-edit", { inRequest: true }))) {
            warning = "Program updated, but the Shopify inventory adjustment failed. Capacity may be out of sync — check System Status > Link Status.";
        }
    } else if (stock?.kind === "tracking-changed") {
        logger.warn(`[SHOPIFY] Program ${updatedProgram.id} maxParticipants transitioned ${before.maxParticipants} -> ${updatedProgram.maxParticipants} (capped/uncapped); inventory not adjusted automatically.`);
        const byHand = updatedProgram.maxParticipants === null
            ? "stop tracking inventory on the public product"
            : "on the public product, track inventory, stop selling when out of stock, and set the stock to the cap less the places already taken";
        warning = `Capacity changed between capped and uncapped. Shopify inventory was not updated automatically. Fix it by hand in Shopify: ${byHand}.`;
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

/** A save refused on rows read under the lock: thrown so the transaction rolls back. */
class EditRefused extends Error {
    constructor(readonly refused: Refused) {
        super(refused.message);
        this.name = "EditRefused";
    }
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
