import type { CheckGate, Prisma } from "@/generated/prisma/client";
import type { DbClient, TxClient } from "@/lib/db-client";
import prisma from "@/lib/prisma";
import { householdCheckStandings, householdQualifies } from "@/lib/membership/checkRejections";
import { checkValidForApplication, householdCheckStarted, jsonField } from "@/lib/membership/checkStanding";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { openProcess, type ProcessStatus } from "@/lib/membership/lifecycle";
import { lockProcessRows } from "@/lib/lockOrder";
import { logBackendError } from "@/lib/logger";

/**
 * The household check gate: one answer, kept on each open household application as
 * `checkGate`, for where the household's background check stands. `householdCheckGate`
 * computes it from the people's check reviews and check dates; `refreshCheckGates` is
 * its one writer, run in the transaction of every change to those rows.
 */

export const BLOCK_REASON = "check review rejected";

const HOUSEHOLD_KINDS = ["INITIAL", "RENEWAL"] as const;

type GateApplication = { id: number; kind: string; status: ProcessStatus; appliesToYear: number | null; membershipYear: number | null };

/**
 * The gate of one open household application:
 *
 * - BLOCKED: someone in the household holds a rejected check review, or the
 *   application stands blocked by a rejection that has not been lifted (the
 *   person may have left the household since);
 * - CLEARED: the household qualifies on its people's checks, judged against the
 *   application's membership year;
 * - UNDERWAY: a lead's check is started, or a review the household asked for waits
 *   to be named;
 * - NOT_STARTED: none of these.
 */
export async function householdCheckGate(db: DbClient, householdId: number, app: GateApplication): Promise<CheckGate> {
    const standings = await householdCheckStandings(db, householdId, await checkValidForApplication(app, db));
    if (standings.members.some((m) => m.disputing.some((r) => r.status === "BLOCKED"))) return "BLOCKED";
    if (app.status === "BLOCKED" && await heldByRecordedRejection(db, app.id)) return "BLOCKED";
    if (householdQualifies(standings)) return "CLEARED";
    return (await householdCheckStarted(db, householdId)) ? "UNDERWAY" : "NOT_STARTED";
}

/** A year the caller is about to write on one application, which its gate is judged against. */
export type GateYear = { processId: number; appliesToYear: number | null };

/**
 * Writes the gate of every open household application of `householdIds`. Locks each
 * household's membership row, then its open applications, and only then reads the
 * people's reviews, so a concurrent review change either commits first and is read
 * here or waits for this transaction. A denied household is skipped: nothing moves
 * its applications until it is restored. `year` judges one application against the
 * membership year a payment is about to record on it.
 */
export async function refreshCheckGates(tx: TxClient, householdIds: readonly (number | null)[], year?: GateYear): Promise<void> {
    const ids = [...new Set(householdIds.filter((id): id is number => id !== null))].sort((a, b) => a - b);
    const live: number[] = [];
    for (const householdId of ids) {
        if (await lockAndFindDeniedHousehold(tx, [householdId]) === null) live.push(householdId);
    }
    const open = await tx.orgMembershipProcess.findMany({
        where: { orgMembership: { householdId: { in: live } }, kind: { in: [...HOUSEHOLD_KINDS] }, ...openProcess.where },
        select: { id: true },
    });
    await lockProcessRows(tx, open.map((a) => a.id));
    const apps = await tx.orgMembershipProcess.findMany({
        where: { id: { in: open.map((a) => a.id) }, ...openProcess.where },
        select: { id: true, kind: true, status: true, appliesToYear: true, membershipYear: true, checkGate: true, orgMembership: { select: { householdId: true } } },
    });
    for (const app of apps) {
        if (!app.orgMembership) continue;
        const judged = year?.processId === app.id ? { ...app, appliesToYear: year.appliesToYear } : app;
        const gate = await householdCheckGate(tx, app.orgMembership.householdId, judged);
        if (gate !== app.checkGate) await tx.orgMembershipProcess.update({ where: { id: app.id }, data: { checkGate: gate } });
    }
}

/**
 * Refreshes the gate of every household with an open application, one household per
 * transaction, after the check window or the year boundary changed. A household that
 * fails is logged and left for the drift report; the rest carry on.
 */
export async function refreshAllCheckGates(): Promise<void> {
    const apps = await prisma.orgMembershipProcess.findMany({
        where: { kind: { in: [...HOUSEHOLD_KINDS] }, ...openProcess.where },
        select: { orgMembership: { select: { householdId: true } } },
    });
    const households = [...new Set(apps.flatMap((a) => (a.orgMembership ? [a.orgMembership.householdId] : [])))];
    for (const householdId of households) {
        try {
            await prisma.$transaction((tx) => refreshCheckGates(tx, [householdId]));
        } catch (error) {
            await logBackendError(error, "household check gate refresh after a Board settings change", { householdId });
        }
    }
}

/**
 * The check reviews recorded as blocking this application since it last entered
 * BLOCKED (a Reopen does not count as entering) and the step it was blocked from, or
 * null when it was blocked by something other than a check review (a household
 * attestation).
 */
export async function recordedBlock(db: DbClient, processId: number): Promise<RecordedBlock | null> {
    const rows = await db.auditLog.findMany({
        where: { tableName: "OrgMembershipProcess", affectedEntityId: processId },
        orderBy: { id: "desc" },
        select: { oldData: true, newData: true },
    });
    return recordedBlockFrom(rows);
}

export type RecordedBlock = { reviewIds: number[]; from: Prisma.JsonValue | undefined };

/** `recordedBlock` over one application's audit rows, newest first. */
export function recordedBlockFrom(rows: readonly { oldData: Prisma.JsonValue | null; newData: Prisma.JsonValue | null }[]): RecordedBlock | null {
    const ids: number[] = [];
    for (const row of rows) {
        const recorded = jsonField(row.newData, "blockingReviewIds");
        if (Array.isArray(recorded)) ids.push(...recorded.filter((v): v is number => typeof v === "number"));
        const entered = jsonField(row.newData, "status") === "BLOCKED" && jsonField(row.oldData, "status") !== "BLOCKED";
        // A Reopen returns to the block the application was closed from, so the reason is that block's.
        if (entered && jsonField(row.newData, "unarchived") !== true) {
            return jsonField(row.newData, "reason") === BLOCK_REASON ? { reviewIds: ids, from: jsonField(row.oldData, "status") } : null;
        }
    }
    return null;
}

/** A check-review block whose recorded reviews are still rejected. */
async function heldByRecordedRejection(db: DbClient, processId: number): Promise<boolean> {
    const block = await recordedBlock(db, processId);
    if (!block?.reviewIds.length) return false;
    return (await db.orgMembershipProcess.count({ where: { id: { in: block.reviewIds }, status: "BLOCKED" } })) > 0;
}
