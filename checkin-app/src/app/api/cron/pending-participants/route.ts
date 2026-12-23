import { NextResponse } from "next/server";
import { withCron } from "@/lib/cronAuth";
import prisma from "@/lib/prisma";
import { STATES } from "@/lib/programs/enrollmentState";
import { resolveHouseholdRecipients } from "@/lib/emailRecipients";
import { deliverOutbox, emailListDecision, enqueueToEach } from "@/lib/emailOutbox";
import { logger } from "@/lib/logger";

/**
 * Non-payment sweep for PENDING_UNPAID and PENDING_DENIED enrollments: sends the household the latest
 * of the day 1/3/6 warnings that is due and not yet sent, and flags day-7+ rows as overdue for the
 * board. The cron NEVER removes anyone: this is core customer service, and a computer isn't enough here.
 * Removal is a human action, done by the board via the
 * program-participants admin surface (`DELETE
 * /api/programs/[id]/participants`), which routes through the hold-ledger
 * release helper in `lib/program/capacity.ts` (see
 * docs/architecture/PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md §3).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const APPROACHING_DAY = 3;
const OVERDUE_DAY = 7;

/** Latest first, so the first one reached is the one due. */
const WARNINGS = [
    { day: 6, key: "participant.pendingWarning.day6" },
    { day: 3, key: "participant.pendingWarning.day3" },
    { day: 1, key: "participant.pendingWarning.day1" },
] as const;
type PendingWarningKey = (typeof WARNINGS)[number]["key"];

interface HouseholdWarning {
    householdId: number | null;
    personId: number;
    personName: string;
    programId: number;
    programName: string;
    pendingSince: Date;
    daysLeft: number;
    key: PendingWarningKey;
}

/**
 * Writes the warning to the household leads ∪ participant through the email outbox and sends it,
 * unless this pending period already has it; a failed send is a stuck item on the Problems list.
 * No household or no address → nothing to email. A warning that could not be written is logged,
 * the next run tries it again, and this run goes on to the next household.
 */
async function notifyHousehold({ householdId, personId, personName, programId, programName, pendingSince, daysLeft, key }: HouseholdWarning): Promise<"sent" | "nothing" | "failed"> {
    if (!householdId) return "nothing";
    try {
        const emails = (await resolveHouseholdRecipients(householdId, personId)).map((r) => r.email);
        if (emails.length === 0) return "nothing";
        const whom = `the household of ${personName} for ${programName}`;
        const once = `${key}:${programId}:${personId}:${pendingSince.getTime()}`;
        // The key alone misses a warning written without one, and would warn an address added since.
        const already = await prisma.emailOutbox.findFirst({
            where: {
                OR: [
                    { idempotencyKey: { startsWith: `${once}:` } },
                    { templateKey: key, recipient: { in: emails }, about: { endsWith: ` to ${whom}` }, createdAt: { gte: pendingSince } },
                ],
            },
            select: { id: true },
        });
        if (already) return "nothing";
        // Only the day-3 copy has a {{daysLeft}} token; the other keys ignore the value.
        const ctx = { programName, daysLeft: String(daysLeft) };
        // All addresses or none: one row marks the whole household as warned.
        const ids = await prisma.$transaction((tx) => enqueueToEach(tx, emails, key, ctx, whom, once));
        await deliverOutbox(ids);
        return "sent";
    } catch (err) {
        logger.error(`[pending-participants] ${key} for person ${personId} could not be written:`, err);
        return "failed";
    }
}

/** When the last completed run of this job started; null when none is on record. */
async function lastRunStart(): Promise<Date | null> {
    const run = await prisma.cronRunLog.findFirst({
        where: { job: "pending-participants", success: true },
        orderBy: { finishedAt: "desc" },
        select: { startedAt: true },
    });
    return run?.startedAt ?? null;
}

interface DigestRow { name: string; programName: string; diffDays: number; }

function digestLines(rows: DigestRow[]): string {
    return rows.map((r) => `${r.name} — ${r.programName} (day ${r.diffDays})`).join("\n");
}

/** One digest per cron run to the board — never per-person — so approaching and overdue
 *  rows land in front of a human instead of a removal happening unattended. */
async function sendLeadershipDigest(approaching: DigestRow[], overdue: DigestRow[]): Promise<void> {
    if (approaching.length === 0 && overdue.length === 0) return;
    await emailListDecision("board", "board.pendingDigest", {
        approachingCount: String(approaching.length),
        overdueCount: String(overdue.length),
        approachingList: digestLines(approaching),
        overdueList: digestLines(overdue),
    });
}

export const GET = withCron(async () => {
        const now = new Date();
        const lastRun = await lastRunStart();
        const pendingParticipants = await prisma.programParticipant.findMany({
            where: {
                // The 7-day non-payment clock owns the unheld places with no open request.
                // A held, refused place is the board's to settle: a denial never resets
                // pendingSince, so this sweep would flag it the night after denial.
                OR: [STATES.PENDING_UNPAID.where, STATES.PENDING_DENIED.where],
                pendingSince: { not: null }
            },
            include: {
                person: true,
                program: true
            }
        });

        let overdueCount = 0;
        let warnedCount = 0;
        let failed = 0;
        const approachingDigest: DigestRow[] = [];
        const overdueDigest: DigestRow[] = [];

        for (const record of pendingParticipants) {
            if (!record.pendingSince) continue;

            const diffTime = Math.abs(now.getTime() - record.pendingSince.getTime());
            const diffDays = Math.floor(diffTime / DAY_MS); // Calculate total full days

            if (diffDays >= OVERDUE_DAY) {
                // Never auto-removed: flagged for the board to act on.
                overdueCount++;
                overdueDigest.push({ name: record.person.name ?? "(no name on file)", programName: record.program.name, diffDays });
            } else if (record.program.phase !== "FINISHED") {
                // An ended program offers no payment, so its families get no reminder to pay.
                const due = WARNINGS.find((w) => diffDays >= w.day);
                if (!due) continue;
                const outcome = await notifyHousehold({
                    householdId: record.person.householdId,
                    personId: record.personId,
                    personName: record.person.name ?? `person #${record.personId}`,
                    programId: record.programId,
                    programName: record.program.name,
                    pendingSince: record.pendingSince,
                    daysLeft: OVERDUE_DAY - diffDays,
                    key: due.key,
                });
                if (outcome === "sent") warnedCount++;
                else if (outcome === "failed") failed++;

                // Listed by the first run after day 3, whether or not the household has an address.
                const approachingFrom = record.pendingSince.getTime() + APPROACHING_DAY * DAY_MS;
                if (diffDays >= APPROACHING_DAY && (!lastRun || approachingFrom > lastRun.getTime())) {
                    approachingDigest.push({ name: record.person.name ?? "(no name on file)", programName: record.program.name, diffDays });
                }
            }
        }

        await sendLeadershipDigest(approachingDigest, overdueDigest);

        return NextResponse.json({ success: true, processed: pendingParticipants.length, warned: warnedCount, overdue: overdueCount, failed });
});
