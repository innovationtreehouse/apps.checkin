import prisma from "@/lib/prisma";
import { ServiceError } from "@checkin/component-kit";
import { leaderEmailRefusal } from "@/lib/programs/leaderEligibility";
import { dollarsToCentsOrNull } from "@checkin/money";
import { orgToday } from "@/lib/appSettings";
import { personActor, recordAudit } from "@/lib/auditActor";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { assertMayTakePosition } from "@/lib/person/positionEligibility";
import { refuseSelfGrant, SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { emailAfterAssignment } from "@/lib/membership/positionCheck";
import { CHECK_ACKNOWLEDGEMENT_CODE } from "@/lib/membership/positionCheckCode";
import { openPersonAgreementOnEngage } from "@/lib/membership/personAgreementTriggers";
import { enqueueNewProgramLeader } from "@/lib/changeNotices";
import { deliverOutbox } from "@/lib/emailOutbox";
import { isProgramNameTaken, PROGRAM_NAME_TAKEN, programNameFields } from "@/lib/programs/nameKey";
import { parseProgramName, resolveProgramYear } from "@/lib/programs/update";
import { programPriceRefusal, copyVolunteers, countLapsedChecks, enqueueCopiedCoreVolunteers, lapsedCheckMessage, loadCopySource, refuseCopiedVolunteers } from "@/lib/programs/copy";
import { fullPriceToSave } from "@/lib/programCheckout";
import { parseDateOnly } from "@/lib/time";

/** The "Start next run" form: the new run's dates and price, and optionally its name and stated year. */
export type NextRunForm = {
    name?: unknown;
    startAt?: unknown;
    endAt?: unknown;
    appliesToYear?: unknown;
    free?: unknown;
    orgMemberPrice?: unknown;
    nonOrgMemberPrice?: unknown;
    acknowledgeCheck?: unknown;
};

export type NextRunResult = { programId: number; notice: string | null };

function dateField(value: unknown, label: string): Date {
    if (typeof value !== "string" || !value) throw new ServiceError(400, `${label} is required`);
    const date = parseDateOnly(value);
    if (!date || isNaN(date.getTime())) throw new ServiceError(400, `Invalid ${label.toLowerCase()}`);
    return date;
}

/**
 * "Start next run": a copy of run `previousId` linked to it, with the form's dates
 * and price. The leader, administrators and volunteers are copied as they stand,
 * except people in archived households, and core volunteers who are not known
 * adults, who are copied as ordinary volunteers. The reminder schedule is copied
 * unsaved, so the leader saves it before reserving or opening. No store product is
 * made: Sync to Shopify mints it once the run may go on sale.
 */
export async function startNextRun(previousId: number, form: NextRunForm, actor: { id: number; isBoardMember: boolean }): Promise<NextRunResult> {
    const previous = await prisma.program.findUnique({
        where: { id: previousId },
        include: {
            nextRun: { select: { id: true } },
            administrators: { select: { personId: true, person: { select: { householdId: true, household: { select: { archivedAt: true } } } } }, orderBy: { personId: "asc" } },
        },
    });
    if (!previous) throw new ServiceError(404, "Program not found");
    if (previous.nextRun) throw new ServiceError(409, "This run already has a next run.");
    const leader = await prisma.person.findUniqueOrThrow({ where: { id: previous.leadMentorId }, select: { id: true, householdId: true, email: true } });
    const leaderNoEmail = leaderEmailRefusal(leader);
    if (leaderNoEmail) throw new ServiceError(400, leaderNoEmail);

    const parsedName = parseProgramName(form.name ?? previous.name);
    if (!parsedName.ok) throw new ServiceError(400, parsedName.message);
    const startAt = dateField(form.startAt, "Start date");
    const endAt = dateField(form.endAt, "End date");
    if (startAt > endAt) throw new ServiceError(400, "Start date must be on or before the end date");
    const year = await resolveProgramYear({ startAt, endAt, supplied: form.appliesToYear, current: null, isBoardMember: actor.isBoardMember });
    if (!year.ok) throw new ServiceError(year.refusal === "forbidden" ? 403 : 400, year.message);

    const orgMemberCents = dollarsToCentsOrNull(form.orgMemberPrice != null ? String(form.orgMemberPrice) : undefined);
    const nonOrgMemberCents = fullPriceToSave({
        orgMemberOnly: previous.orgMemberOnly,
        orgMemberPriceCents: orgMemberCents,
        nonOrgMemberPriceCents: dollarsToCentsOrNull(form.nonOrgMemberPrice != null ? String(form.nonOrgMemberPrice) : undefined),
    });
    const priceRefusal = programPriceRefusal({ free: form.free, orgMemberCents, nonOrgMemberCents, orgMemberOnly: previous.orgMemberOnly });
    if (priceRefusal) throw new ServiceError(400, priceRefusal);

    const source = await loadCopySource(previousId);
    if (!source) throw new ServiceError(404, "Program not found");
    const administrators = previous.administrators.filter((a) => a.person.household?.archivedAt == null);
    const skippedAdministrators = previous.administrators.length - administrators.length;

    // Nobody hands themself or their household a place on the staff, the copy included.
    const granted = [
        { personId: leader.id, householdId: leader.householdId, table: "Program" as const },
        ...administrators.map((a) => ({ personId: a.personId, householdId: a.person.householdId, table: "ProgramAdministrator" as const })),
    ];
    for (const g of granted) {
        if (await refuseSelfGrant(prisma, actor.id, { personId: g.personId, householdId: g.householdId }, { table: g.table, attempted: { copiedFromProgramId: previousId } })) {
            throw new ServiceError(403, SELF_GRANT_REFUSAL_MESSAGE);
        }
    }
    if (await refuseCopiedVolunteers(actor.id, source)) throw new ServiceError(403, SELF_GRANT_REFUSAL_MESSAGE);

    const today = await orgToday();
    const acknowledged = form.acknowledgeCheck === true;
    const lapsed = await countLapsedChecks(source.volunteers, today);
    if (lapsed > 0 && !acknowledged) throw new ServiceError(409, lapsedCheckMessage(lapsed), CHECK_ACKNOWLEDGEMENT_CODE);

    let created: { id: number; name: string; leadMentorId: number };
    let ackIds: number[];
    let emails: number[];
    try {
        ({ created, ackIds, emails } = await prisma.$transaction(async (tx) => {
            const staff = [leader.id, ...administrators.map((a) => a.personId), ...source.volunteers.map((v) => v.personId)];
            await lockLiveHouseholdsOf(tx, staff);
            await assertMayTakePosition(tx, leader.id);
            const run = await tx.program.create({
                data: {
                    ...programNameFields(parsedName.name),
                    previousRunId: previousId,
                    leadMentorId: previous.leadMentorId,
                    startAt,
                    endAt,
                    appliesToYear: year.appliesToYear,
                    minAge: previous.minAge,
                    maxAge: previous.maxAge,
                    orgMemberOnly: previous.orgMemberOnly,
                    publiclyVisible: previous.publiclyVisible,
                    maxParticipants: previous.maxParticipants,
                    announceOnOpen: previous.announceOnOpen,
                    reservationsEnabled: previous.reservationsEnabled,
                    ongoing: previous.ongoing,
                    confirmationReminderDays: previous.confirmationReminderDays,
                    participantsGoogleGroupEmail: previous.participantsGoogleGroupEmail,
                    parentsGoogleGroupEmail: previous.parentsGoogleGroupEmail,
                    mentorsGoogleGroupEmail: previous.mentorsGoogleGroupEmail,
                    externalGoogleGroupEmail: previous.externalGoogleGroupEmail,
                    orgMemberPriceCents: orgMemberCents,
                    nonOrgMemberPriceCents: nonOrgMemberCents,
                },
            });
            await recordAudit(tx, personActor(actor.id), {
                action: "CREATE",
                tableName: "Program",
                affectedEntityId: run.id,
                newData: { ...run, copiedFromProgramId: previousId },
            });
            for (const a of administrators) {
                await tx.programAdministrator.create({ data: { programId: run.id, personId: a.personId } });
                await recordAudit(tx, personActor(actor.id), {
                    action: "CREATE",
                    tableName: "ProgramAdministrator",
                    affectedEntityId: a.personId,
                    secondaryAffectedEntity: run.id,
                    newData: { programId: run.id, personId: a.personId, copiedFromProgramId: previousId },
                });
            }
            const ids = await copyVolunteers(tx, run.id, source.volunteers, actor.id, acknowledged, today);
            const emailIds = [...await enqueueNewProgramLeader(tx, run), ...await enqueueCopiedCoreVolunteers(tx, run, source.volunteers)];
            return { created: run, ackIds: ids, emails: emailIds };
        }));
    } catch (e) {
        if (isProgramNameTaken(e)) throw new ServiceError(409, `${PROGRAM_NAME_TAKEN} Give the next run its own name.`);
        if (isPrismaError(e, "P2002")) throw new ServiceError(409, "This run already has a next run.");
        throw e;
    }

    await openPersonAgreementOnEngage(created.leadMentorId);
    for (const a of administrators) await openPersonAgreementOnEngage(a.personId);
    for (const v of source.volunteers) await openPersonAgreementOnEngage(v.personId);
    for (const ackId of ackIds) await emailAfterAssignment([ackId], actor.id);
    await deliverOutbox(emails);

    return { programId: created.id, notice: copyNotice(source.skippedVolunteerIds.length, source.demotedCoreIds.length, skippedAdministrators, (nonOrgMemberCents ?? 0) > 0) };
}

function copyNotice(skippedVolunteers: number, demotedCore: number, skippedAdministrators: number, priced: boolean): string | null {
    const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    const notices = [
        skippedVolunteers > 0 && `${plural(skippedVolunteers, "volunteer was", "volunteers were")} not copied because their household is archived.`,
        skippedAdministrators > 0 && `${plural(skippedAdministrators, "administrator was", "administrators were")} not copied because their household is archived.`,
        demotedCore > 0 && `${plural(demotedCore, "core volunteer was", "core volunteers were")} copied as ${demotedCore === 1 ? "a plain volunteer" : "plain volunteers"}: a core volunteer must be an adult.`,
        priced && "Run Sync to Shopify once the run is ready to go on sale.",
    ].filter((n): n is string => typeof n === "string");
    return notices.length > 0 ? notices.join(" ") : null;
}
