import { NextResponse } from "next/server";
import { withCron } from "@/lib/cronAuth";
import prisma from "@/lib/prisma";
import { STATES } from "@/lib/programs/enrollmentState";
import { resolveHouseholdRecipients } from "@/lib/emailRecipients";
import { deliverOutbox, emailListDecision, enqueueToEach } from "@/lib/emailOutbox";
import { logger } from "@/lib/logger";

/**
 * Non-payment sweep for PENDING_UNPAID enrollments: warns the household at day
 * 1/3/6 and flags day-7+ rows as overdue for the board. The cron NEVER removes
 * anyone: this is core customer service, and a computer isn't enough here.
 * Removal is a human action, done by the board via the
 * program-participants admin surface (`DELETE
 * /api/programs/[id]/participants`), which routes through the hold-ledger
 * release helper in `lib/program/capacity.ts` (see
 * docs/architecture/PROGRAM_CAPACITY_AND_SCHOLARSHIPS.md §3).
 */

type PendingWarningKey = "participant.pendingWarning.day1" | "participant.pendingWarning.day3" | "participant.pendingWarning.day6";

/**
 * Writes the warning to the household leads ∪ participant through the email outbox and sends it;
 * a failed send is a stuck item on the Problems list. No household → nothing to email. A warning
 * that could not be written is logged and returns false, and the run goes on to the next household.
 * `once` keys the rows, so a rerun the same day writes no second copy and resends nothing.
 */
async function notifyHousehold(householdId: number | null | undefined, personId: number, personName: string, key: PendingWarningKey, programName: string, once: string): Promise<boolean> {
    if (!householdId) return true;
    try {
        const recipients = await resolveHouseholdRecipients(householdId, personId);
        const whom = `the household of ${personName} for ${programName}`;
        await deliverOutbox(await enqueueToEach(prisma, recipients.map((r) => r.email), key, { programName }, whom, once));
        return true;
    } catch (err) {
        logger.error(`[pending-participants] ${key} for person ${personId} could not be written:`, err);
        return false;
    }
}

interface DigestRow { name: string; programName: string; diffDays: number; }

function digestLines(rows: DigestRow[]): string {
    return rows.map((r) => `${r.name} — ${r.programName} (day ${r.diffDays})`).join("\n");
}

/** One digest per cron run to the board — never per-person — so day-3 and overdue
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
        const pendingParticipants = await prisma.programParticipant.findMany({
            where: {
                // The 7-day non-payment clock owns exactly PENDING_UNPAID
                // (enrollmentState §3). Its `where` carries isPaymentPlanRequested:false,
                // which is what keeps HOLD_FAILED (req=true) and denied applicants
                // (den≠null, settled by the board) out of this sweep —
                // a denial never resets pendingSince, so without that they'd be
                // flagged the night after denial.
                ...STATES.PENDING_UNPAID.where,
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
            const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24)); // Calculate total full days

            if (diffDays >= 7) {
                // Never auto-removed: flagged for the board to act on.
                overdueCount++;
                overdueDigest.push({ name: record.person.name ?? "(no name on file)", programName: record.program.name, diffDays });
            } else if (record.program.phase !== "FINISHED" && (diffDays === 6 || diffDays === 3 || diffDays === 1)) {
                // An ended program offers no payment, so its families get no reminder to pay.
                const key = diffDays === 6
                    ? "participant.pendingWarning.day6"
                    : diffDays === 3
                        ? "participant.pendingWarning.day3"
                        : "participant.pendingWarning.day1";
                const once = `${key}:${record.programId}:${record.personId}:${record.pendingSince.getTime()}`;
                if (await notifyHousehold(record.person.householdId, record.personId, record.person.name ?? `person #${record.personId}`, key, record.program.name, once)) warnedCount++;
                else failed++;
                if (diffDays === 3) {
                    approachingDigest.push({ name: record.person.name ?? "(no name on file)", programName: record.program.name, diffDays });
                }
            }
        }

        await sendLeadershipDigest(approachingDigest, overdueDigest);

        return NextResponse.json({ success: true, processed: pendingParticipants.length, warned: warnedCount, overdue: overdueCount, failed });
});
