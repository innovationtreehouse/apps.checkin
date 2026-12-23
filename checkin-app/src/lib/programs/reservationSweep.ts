import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import type { Program } from "@/generated/prisma/client";
import { formatCents } from "@checkin/money";
import { ServiceError } from "@checkin/component-kit";
import { config } from "@/lib/config";
import { logger } from "@/lib/logger";
import { fullPriceToShow } from "@/lib/programCheckout";
import { formatDateOnly } from "@/lib/time";
import { deliverOutbox, enqueueTemplated, enqueueToHouseholdLeads, enqueueToList } from "@/lib/emailOutbox";
import { listAddress } from "@/lib/emailRecipients";
import { netReservationChanges, type NetChange } from "@/lib/programs/reservationNetting";
import { reminderDay } from "@/lib/programs/reservationRules";
import { releaseAtDeadline } from "@/lib/programs/reservations";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long before an ongoing run ends the Board and the run's leader are first reminded it has no next run. */
export const ONGOING_REMINDER_LEAD_DAYS = 30;
/** A reminder sent this close to a week ago counts as a week ago, so a run a little earlier than last week's still sends. */
const ONGOING_REMINDER_EVERY_MS = 7 * DAY_MS - 12 * 60 * 60 * 1000;

export type SweepStep = { sent: number; failed: number };

type RunFacts = Pick<Program, "id" | "name" | "orgMemberOnly" | "appliesToYear" | "orgMemberPriceCents" | "nonOrgMemberPriceCents" | "confirmationDeadline">;

const RUN_FACTS = {
    id: true, name: true, orgMemberOnly: true, appliesToYear: true,
    orgMemberPriceCents: true, nonOrgMemberPriceCents: true, confirmationDeadline: true,
} as const;

const amountText = (cents: number): string => (cents === 0 ? "free" : formatCents(cents));

/** The price a family would confirm at, as the program page words it. */
export function priceText(run: Pick<Program, "orgMemberOnly" | "orgMemberPriceCents" | "nonOrgMemberPriceCents">): string {
    if ((run.orgMemberPriceCents ?? 0) === 0 && (run.nonOrgMemberPriceCents ?? 0) === 0) return "free";
    const fullPriceCents = fullPriceToShow(run);
    const prices = [
        run.orgMemberPriceCents !== null ? `${amountText(run.orgMemberPriceCents)} for Treehouse Members` : null,
        fullPriceCents !== null ? `${amountText(fullPriceCents)} full price` : null,
    ];
    return prices.filter((p) => p !== null).join(", ");
}

const dateText = (date: Date | null): string => (date ? formatDateOnly(date, { dateStyle: "medium" }) : "the deadline");
const programLink = (programId: number): string => `${config.baseUrl()}/programs/${programId}`;
const opsLink = (programId: number): string => `${config.baseUrl()}/program-ops/programs/${programId}`;
const nameOf = (person: { name: string | null }): string => person.name ?? "Unnamed";

function heldTerms(run: RunFacts): string {
    const terms = [priceText(run), `confirm by ${dateText(run.confirmationDeadline)}`];
    if (run.orgMemberOnly) terms.push(`for Treehouse Members: your membership must cover ${run.appliesToYear}`);
    return terms.join("; ");
}

/** One summary line for a person's net change. */
export function changeLine(personName: string, change: NetChange, runs: ReadonlyMap<number, RunFacts>): string {
    const runName = (id: number) => runs.get(id)?.name ?? `program #${id}`;
    const terms = (id: number) => {
        const run = runs.get(id);
        return run ? ` (${heldTerms(run)})` : "";
    };
    switch (change.kind) {
        case "reserved": return `${personName}: reserved on ${runName(change.programId)}${terms(change.programId)}`;
        case "released": return `${personName}: released from ${runName(change.programId)}`;
        case "moved": return `${personName}: moved from ${runName(change.fromProgramId)} to ${runName(change.toProgramId)}${terms(change.toProgramId)}`;
    }
}

/** Runs `work`, which records a send and writes its emails to the outbox, in one transaction; then sends what committed. Null means nothing was due. */
async function inOneTransaction(work: (tx: TxClient) => Promise<number[] | null>): Promise<number> {
    const ids = await prisma.$transaction(async (tx) => work(tx));
    if (!ids) return 0;
    await deliverOutbox(ids);
    return ids.length;
}

/** Another nightly run stamped a household's notices first and sends its summary. */
class SummaryTakenError extends Error {}

/**
 * One `program.reservation.changes` email per household with unsent notices: a
 * line per person's net change since the last summary. Every notice read is
 * stamped sent in the same transaction, whether or not it nets to a line.
 */
export async function sendReservationSummaries(): Promise<SweepStep> {
    const notices = await prisma.reservationNotice.findMany({
        where: { sentAt: null },
        select: { id: true, personId: true, programId: true, kind: true, createdAt: true, person: { select: { name: true, householdId: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (notices.length === 0) return { sent: 0, failed: 0 };

    const runs = new Map((await prisma.program.findMany({
        where: { id: { in: [...new Set(notices.map((n) => n.programId))] } },
        select: RUN_FACTS,
    })).map((r) => [r.id, r]));

    const households = new Map<number, typeof notices>();
    for (const notice of notices) {
        const list = households.get(notice.person.householdId) ?? [];
        list.push(notice);
        households.set(notice.person.householdId, list);
    }

    const result: SweepStep = { sent: 0, failed: 0 };
    for (const [householdId, householdNotices] of households) {
        const people = new Map<number, typeof notices>();
        for (const notice of householdNotices) people.set(notice.personId, [...(people.get(notice.personId) ?? []), notice]);

        const lines: string[] = [];
        const heldRuns: number[] = [];
        for (const personNotices of people.values()) {
            for (const change of netReservationChanges(personNotices)) {
                lines.push(changeLine(nameOf(personNotices[0].person), change, runs));
                if (change.kind === "reserved") heldRuns.push(change.programId);
                if (change.kind === "moved") heldRuns.push(change.toProgramId);
            }
        }
        const link = heldRuns.length > 0 ? programLink(heldRuns[0]) : `${config.baseUrl()}/programs`;
        const ids = householdNotices.map((n) => n.id);
        try {
            result.sent += await inOneTransaction(async (tx) => {
                const { count } = await tx.reservationNotice.updateMany({ where: { id: { in: ids }, sentAt: null }, data: { sentAt: new Date() } });
                if (count !== ids.length) throw new SummaryTakenError();
                if (lines.length === 0) return [];
                return enqueueToHouseholdLeads(tx, householdId, "program.reservation.changes", { changes: lines.join("\n"), link });
            });
        } catch (err) {
            if (err instanceof SummaryTakenError) continue;
            result.failed += 1;
            logger.error(`Nightly cron: the reservation summary for household ${householdId} failed:`, err);
        }
    }
    return result;
}

/**
 * One `program.reservation.reminder` per household still holding a reservation
 * on a run, once a scheduled day before its deadline has come. Every unsent day
 * on or before today goes in one send, so a missed night sends one late
 * reminder. The days are recorded on the run with the emails, so each sends once.
 */
export async function sendReservationReminders(today: Date): Promise<SweepStep> {
    const runs = await prisma.program.findMany({
        where: { confirmationDeadline: { gt: today }, participants: { some: { status: "RESERVED" } } },
        select: { ...RUN_FACTS, confirmationReminderDays: true, confirmationRemindersSent: true },
    });
    const result: SweepStep = { sent: 0, failed: 0 };
    for (const run of runs) {
        const deadline = run.confirmationDeadline;
        if (!deadline) continue;
        const due = run.confirmationReminderDays.filter((d) =>
            !run.confirmationRemindersSent.includes(d) && reminderDay(deadline, d).getTime() <= today.getTime());
        if (due.length === 0) continue;
        const daysLeft = Math.round((deadline.getTime() - today.getTime()) / DAY_MS);
        try {
            result.sent += await inOneTransaction(async (tx) => {
                const { count } = await tx.program.updateMany({
                    where: { id: run.id, confirmationDeadline: deadline, NOT: { confirmationRemindersSent: { hasSome: due } } },
                    data: { confirmationRemindersSent: { push: due } },
                });
                // Sent already, or the deadline moved since the read.
                if (count === 0) return null;
                const reserved = await tx.programParticipant.findMany({
                    where: { programId: run.id, status: "RESERVED" },
                    select: { person: { select: { name: true, householdId: true } } },
                    orderBy: { personId: "asc" },
                });
                const ids: number[] = [];
                for (const [householdId, names] of byHousehold(reserved)) {
                    ids.push(...await enqueueToHouseholdLeads(tx, householdId, "program.reservation.reminder", {
                        programName: run.name,
                        people: names.join(", "),
                        price: priceText(run),
                        deadline: dateText(deadline),
                        daysLeft: String(daysLeft),
                        link: programLink(run.id),
                    }));
                }
                return ids;
            });
        } catch (err) {
            result.failed += 1;
            logger.error(`Nightly cron: the reservation reminder (days ${due.join(", ")} before) for program ${run.id} failed:`, err);
        }
    }
    return result;
}

function byHousehold(rows: ReadonlyArray<{ person: { name: string | null; householdId: number } }>): Map<number, string[]> {
    const households = new Map<number, string[]>();
    for (const { person } of rows) households.set(person.householdId, [...(households.get(person.householdId) ?? []), nameOf(person)]);
    return households;
}

/**
 * Once a run's deadline has passed, every reservation still unconfirmed on it is
 * removed through the exit path. The household's `program.reservation.released`
 * is written in each release's own transaction, so a released place is never
 * left untold. The run's leader and the Board then get one summary per run.
 */
export async function releaseExpiredReservations(today: Date): Promise<SweepStep & { released: number }> {
    const runs = await prisma.program.findMany({
        where: { confirmationDeadline: { lt: today }, participants: { some: { status: "RESERVED" } } },
    });
    const result = { sent: 0, failed: 0, released: 0 };
    for (const run of runs) {
        const reserved = await prisma.programParticipant.findMany({
            where: { programId: run.id, status: "RESERVED" },
            select: { personId: true, person: { select: { name: true, householdId: true } } },
            orderBy: { personId: "asc" },
        });
        const released: typeof reserved = [];
        for (const row of reserved) {
            const ids: number[] = [];
            try {
                await releaseAtDeadline(run, row.personId, today, async (tx) => {
                    ids.push(...await enqueueToHouseholdLeads(tx, row.person.householdId, "program.reservation.released", {
                        programName: run.name, people: nameOf(row.person), link: programLink(run.id),
                    }));
                });
            } catch (err) {
                // Confirmed or declined since the read, or the deadline moved: nothing to release.
                if (err instanceof ServiceError && err.status === 404) continue;
                result.failed += 1;
                logger.error(`Nightly cron: could not release the reservation of person ${row.personId} on program ${run.id}:`, err);
                continue;
            }
            released.push(row);
            await deliverOutbox(ids);
            result.sent += ids.length;
        }
        if (released.length === 0) continue;
        result.released += released.length;
        try {
            result.sent += await inOneTransaction(async (tx) => {
                const summary = {
                    programName: run.name,
                    count: String(released.length),
                    people: released.map((r) => nameOf(r.person)).join("\n"),
                    link: opsLink(run.id),
                };
                const ids: number[] = [];
                const leader = await tx.person.findUnique({ where: { id: run.leadMentorId }, select: { email: true } });
                if (leader?.email) {
                    ids.push(await enqueueTemplated(tx, "program.reservation.releasedSummary", leader.email, summary, `Released-reservations summary to the leader of ${run.name}`));
                }
                ids.push(await enqueueToList(tx, "board", "program.reservation.releasedSummary", summary));
                return ids;
            });
        } catch (err) {
            result.failed += 1;
            // Each release's audit row names the person; the ids here say which run's summary is missing.
            logger.error(`Nightly cron: the release summary for program ${run.id} (people ${released.map((r) => r.personId).join(", ")}) failed:`, err);
        }
    }
    return result;
}

/**
 * A weekly `program.ongoingNoNextRun` email to the Board, and a copy to the run's
 * leader, for each ongoing run with no next run, from 30 days before it ends
 * until a next run exists or the Board turns ongoing off. A leader whose address
 * is the Board list's gets only the Board's copy. The send is recorded on the run
 * with the emails.
 */
export async function remindOngoingWithoutNextRun(today: Date, now: Date = new Date()): Promise<SweepStep> {
    const runs = await prisma.program.findMany({
        where: {
            ongoing: true,
            nextRun: { is: null },
            endAt: { lte: new Date(today.getTime() + ONGOING_REMINDER_LEAD_DAYS * DAY_MS) },
            OR: [{ ongoingReminderSentAt: null }, { ongoingReminderSentAt: { lte: new Date(now.getTime() - ONGOING_REMINDER_EVERY_MS) } }],
        },
        select: { id: true, name: true, endAt: true, ongoingReminderSentAt: true, leadMentor: { select: { email: true } } },
    });
    const result: SweepStep = { sent: 0, failed: 0 };
    for (const run of runs) {
        try {
            result.sent += await inOneTransaction(async (tx) => {
                const { count } = await tx.program.updateMany({
                    where: { id: run.id, ongoingReminderSentAt: run.ongoingReminderSentAt },
                    data: { ongoingReminderSentAt: now },
                });
                if (count === 0) return null;
                const ctx = { programName: run.name, endDate: dateText(run.endAt), link: opsLink(run.id) };
                const ids = [await enqueueToList(tx, "board", "program.ongoingNoNextRun", ctx)];
                const leaderEmail = run.leadMentor.email?.trim();
                if (leaderEmail && leaderEmail.toLowerCase() !== (await listAddress("board", tx))?.toLowerCase()) {
                    ids.push(await enqueueTemplated(tx, "program.ongoingNoNextRun", leaderEmail, ctx, `Ongoing-run-without-next-run email to the leader of ${run.name}`));
                }
                return ids;
            });
        } catch (err) {
            result.failed += 1;
            logger.error(`Nightly cron: the ongoing-run reminder for program ${run.id} failed:`, err);
        }
    }
    return result;
}
