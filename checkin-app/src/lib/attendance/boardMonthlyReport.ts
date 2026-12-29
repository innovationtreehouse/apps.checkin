import type { Prisma } from "@/generated/prisma/client";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import { SHORT_ARRIVAL_TABLE, SHORT_DEPARTURE_TABLE } from "@/lib/attendance/scan";
import { postToList } from "@/lib/emailOutbox";
import prisma from "@/lib/prisma";
import { calendarDay, calendarDayIn, dayStartIn, formatDate, formatDateOnly, formatDateTime } from "@/lib/time";

/**
 * The Board's monthly supervision email: one email for each month that has ended,
 * listing the visits the nightly run closed, the keyholders still in at close, the
 * youth who arrived while the room was short of two-deep, the departures that left
 * a youth without two-deep cover, and the corrections that showed the room short of
 * two-deep. Each event belongs to the month its audit row was written in.
 */

/** The first month whose departures, keyholders and corrections are all recorded; no report covers an earlier one. */
export const FIRST_REPORT_MONTH = "2027-01";

export const NOTHING_TO_REPORT = "Nothing to report: no visits closed by the nightly run, no keyholder in at close, no youth arriving while the room was short of two-deep, no departure that left a youth without two-deep cover, and no correction that showed the room short of two-deep.";

/** An audit row's JSON as an object, or empty when it is not one. */
function fields(json: Prisma.JsonValue | null): Record<string, unknown> {
    return typeof json === "object" && json !== null && !Array.isArray(json) ? json : {};
}

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** The report's lines for audit rows written in [from, to). */
export async function monthLines(from: Date, to: Date, timeZone: string): Promise<string[]> {
    const rows = await prisma.auditLog.findMany({
        where: {
            tableName: { in: ["FacilityClose", "SYSTEM_NOTIFY", SHORT_ARRIVAL_TABLE, SHORT_DEPARTURE_TABLE, "Visit"] },
            timestamp: { gte: from, lt: to },
        },
        orderBy: { timestamp: "asc" },
        select: { tableName: true, timestamp: true, actorId: true, affectedEntityId: true, secondaryAffectedEntity: true, oldData: true, newData: true },
    });

    // One line per visit the sweep closed, however many segments it departed as.
    const swept = new Map<number, number>();
    const keyholders: { visitId: number; at: Date }[] = [];
    const arrivals: Date[] = [];
    const departures: { personId: number; at: Date; replayed: boolean }[] = [];
    const corrections: { visitId: number; actorId: number; at: Date; shortAt: Date }[] = [];
    for (const r of rows) {
        const next = fields(r.newData);
        if (r.tableName === "FacilityClose" && next.via === "NIGHTLY_SWEEP") {
            const segment = num(next.visitId);
            const original = num(fields(r.oldData).visitId) ?? segment;
            if (original !== null && segment !== null && !swept.has(original)) swept.set(original, segment);
        } else if (r.tableName === "SYSTEM_NOTIFY" && Array.isArray(next.keyholderVisitIds)) {
            for (const id of next.keyholderVisitIds) if (typeof id === "number") keyholders.push({ visitId: id, at: r.timestamp });
        } else if (r.tableName === SHORT_ARRIVAL_TABLE) {
            arrivals.push(typeof next.arrivedAt === "string" ? new Date(next.arrivedAt) : r.timestamp);
        } else if (r.tableName === SHORT_DEPARTURE_TABLE && r.secondaryAffectedEntity !== null) {
            // A replayed departure's row is written when the scan reaches the server, after the person left.
            departures.push({
                personId: r.secondaryAffectedEntity,
                at: typeof next.departedAt === "string" ? new Date(next.departedAt) : r.timestamp,
                replayed: next.replayed === true,
            });
        } else if (r.tableName === "Visit" && typeof next.twoDeepShortAt === "string") {
            corrections.push({ visitId: r.affectedEntityId, actorId: r.actorId, at: r.timestamp, shortAt: new Date(next.twoDeepShortAt) });
        }
    }

    const visitIds = [...swept.keys(), ...swept.values(), ...keyholders.map(k => k.visitId), ...corrections.map(c => c.visitId)];
    const visits = new Map((await prisma.visit.findMany({
        where: { id: { in: [...new Set(visitIds)] } },
        select: { id: true, arrivedAt: true, personId: true },
    })).map(v => [v.id, v]));
    const personIds = [...visits.values()].map(v => v.personId).concat(departures.map(d => d.personId), corrections.map(c => c.actorId));
    const names = new Map((await prisma.person.findMany({
        where: { id: { in: [...new Set(personIds)] } },
        select: { id: true, name: true },
    })).map(p => [p.id, p.name]));

    const who = (personId: number | undefined) => (personId === undefined ? "someone" : names.get(personId) || `person #${personId}`);
    const at = (d: Date) => formatDateTime(d, { timeZone, dateStyle: "medium", timeStyle: "short" });
    const day = (d: Date) => formatDate(d, { timeZone, dateStyle: "medium" });

    return [
        ...[...swept].map(([original, segment]) => {
            const v = visits.get(original) ?? visits.get(segment);
            return `Closed by the nightly run: ${who(v?.personId)}, checked in ${v ? at(v.arrivedAt) : `(visit #${original})`}`;
        }),
        ...keyholders.map(k => {
            const v = visits.get(k.visitId);
            return `Keyholder still checked in at close: ${who(v?.personId)}, the night of ${day(v?.arrivedAt ?? k.at)}`;
        }),
        ...arrivals.map(a => `A youth arrived while the room was short of two-deep: ${at(a)}`),
        ...departures.map(d => `Left a youth without two-deep cover: ${who(d.personId)} checked out ${at(d.at)}${d.replayed ? ", while the kiosk was offline" : ""}`),
        ...corrections.map(c => `A correction showed the room short of two-deep at ${at(c.shortAt)}: ${who(c.actorId)} corrected ${who(visits.get(c.visitId)?.personId)}'s visit #${c.visitId} on ${day(c.at)}`),
    ];
}

/**
 * Writes the report for the month just ended to the Board list through the outbox and
 * sends it, on the first night its row is missing: the 1st, or the next night a run
 * completes. The month's key makes a rerun write nothing, so it goes once; a failed
 * send is the outbox's stuck item.
 */
export async function sendBoardMonthlyReport(now: Date = new Date()): Promise<{ month: string } | null> {
    const timeZone = await resolveDisplayTimezone();
    const today = calendarDayIn(now, timeZone);
    const monthEnd = calendarDay(today.getUTCFullYear(), today.getUTCMonth(), 1);
    const monthStart = calendarDay(today.getUTCFullYear(), today.getUTCMonth() - 1, 1);
    const month = monthStart.toISOString().slice(0, 7);
    if (month < FIRST_REPORT_MONTH) return null;
    const key = `board.supervisionMonthly:${month}`;
    if (await prisma.emailOutbox.findUnique({ where: { idempotencyKey: key }, select: { id: true } })) return null;
    const lines = await monthLines(dayStartIn(monthStart, timeZone), dayStartIn(monthEnd, timeZone), timeZone);
    await postToList("board", "board.supervisionMonthly", {
        month: formatDateOnly(monthStart, { month: "long", year: "numeric" }),
        items: lines.length > 0 ? lines.join("\n") : NOTHING_TO_REPORT,
    }, key);
    return { month };
}
