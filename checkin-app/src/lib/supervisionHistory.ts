import type { DbClient } from "@/lib/db-client";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import {
    MIN_SUPERVISING_ADULTS,
    SUPERVISION_PERSON_SELECT,
    clearanceSettings,
    isSupervisingAdult,
    uncoveredYouth,
    type ClearanceSettings,
    type SupervisionPerson,
} from "@/lib/supervision";
import { isYouthPerson } from "@/lib/programAge";
import { calendarDayIn } from "@/lib/time";

/**
 * Two-deep at a past time, for corrections and late kiosk scans. A person's age, clearance
 * and membership are read as they are now, and a program seat as it stands now;
 * the record holds no history of them.
 */

type Span = { from: Date; to: Date };

type RoomVisit = {
    id: number;
    arrivedAt: Date;
    departedAt: Date | null;
    person: SupervisionPerson;
    meetings: Span[];
};

export type Room = { visits: RoomVisit[]; settings: ClearanceSettings; timeZone: string };

async function readRoom(db: DbClient, span: Span): Promise<Room> {
    const [rows, settings, timeZone] = await Promise.all([
        db.visit.findMany({
            where: {
                deletedAt: null,
                arrivedAt: { lt: span.to },
                OR: [{ departedAt: null }, { departedAt: { gt: span.from } }],
            },
            select: {
                id: true,
                arrivedAt: true,
                departedAt: true,
                person: {
                    select: {
                        ...SUPERVISION_PERSON_SELECT,
                        programParticipants: {
                            where: { status: "ACTIVE" },
                            select: { program: { select: { events: {
                                where: { startAt: { lte: span.to }, endAt: { gte: span.from } },
                                select: { startAt: true, endAt: true },
                            } } } },
                        },
                    },
                },
            },
        }),
        clearanceSettings(db),
        resolveDisplayTimezone(db),
    ]);
    const visits = rows.map(({ person: { programParticipants, ...person }, ...v }) => ({
        ...v,
        person,
        meetings: programParticipants.flatMap(pp => pp.program.events.map(e => ({ from: e.startAt, to: e.endAt }))),
    }));
    return { visits, settings, timeZone };
}

/** At `t`: the visits of youth no adult of their own household covers, and how many supervising households are inside. */
function coverAt(room: Room, t: Date): { uncovered: number[]; supervising: number } {
    const today = calendarDayIn(t, room.timeZone);
    const present = room.visits.filter(v => v.arrivedAt <= t && (v.departedAt === null || v.departedAt > t));
    const rows = present.map(v => ({
        id: v.id,
        householdId: v.person.householdId,
        youth: !v.person.isDeclaredAdult && isYouthPerson(v.person, today, { unknownIs: "youth" }),
    }));
    const supervising = new Set(present
        .filter(v => isSupervisingAdult(v.person, room.settings, today, () => v.meetings.some(m => m.from <= t && m.to >= t)))
        .map(v => v.person.householdId));
    return { uncovered: uncoveredYouth(rows).map(v => v.id), supervising: supervising.size };
}

/**
 * The room at `t` holds an uncovered youth, with fewer than two supervising households.
 * With `youthVisitId`, only when that visit is itself such a youth's.
 */
function shortAt(room: Room, t: Date, youthVisitId?: number): boolean {
    const { uncovered, supervising } = coverAt(room, t);
    return supervising < MIN_SUPERVISING_ADULTS && uncovered.some(id => youthVisitId === undefined || id === youthVisitId);
}

/** The earliest moment in `span` at which `after` is short of two-deep and `before` is not. */
export function firstNewShortfall(before: Room, after: Room, span: Span): Date | null {
    const moments = [span.from, ...[...before.visits, ...after.visits].flatMap(v => [v.arrivedAt, v.departedAt])]
        .filter((t): t is Date => t !== null && t >= span.from && t < span.to)
        .sort((a, b) => a.getTime() - b.getTime());
    return moments.find(t => shortAt(after, t) && !shortAt(before, t)) ?? null;
}

/**
 * Reads the room over `span` before a correction writes; `after` reads it again
 * and gives the audit row's mark when the correction newly shows a moment short
 * of two-deep. Both reads go through the correction's transaction.
 */
export async function twoDeepProbe(db: DbClient, span: Span): Promise<{ after: () => Promise<{ twoDeepShortAt?: string }> }> {
    const before = await readRoom(db, span);
    return {
        after: async () => {
            const at = firstNewShortfall(before, await readRoom(db, span), span);
            return at ? { twoDeepShortAt: at.toISOString() } : {};
        },
    };
}

/** The visits around the instant `t`, one that ended at it included. */
const readRoomAround = (db: DbClient, t: Date) => readRoom(db, { from: new Date(t.getTime() - 1), to: new Date(t.getTime() + 1) });

/** Whether this visit's youth arrived uncovered into a room short of supervising adults, read at the arrival time. */
export async function arrivalWasShort(db: DbClient, visit: { id: number; arrivedAt: Date }): Promise<boolean> {
    return shortAt(await readRoomAround(db, visit.arrivedAt), visit.arrivedAt, visit.id);
}

/**
 * Whether a departure already written left the room short at its time, and took away a
 * supervising household or a youth's own household adult: the departures the kiosk stops live.
 */
export async function departureLeftShort(db: DbClient, visit: { id: number; departedAt: Date }): Promise<boolean> {
    const room = await readRoomAround(db, visit.departedAt);
    if (!shortAt(room, visit.departedAt)) return false;
    const after = coverAt(room, visit.departedAt);
    const stayed = coverAt({ ...room, visits: room.visits.map(v => (v.id === visit.id ? { ...v, departedAt: null } : v)) }, visit.departedAt);
    return after.supervising < stayed.supervising || after.uncovered.some(id => !stayed.uncovered.includes(id));
}

/** The stretch a correction from `old` to `next` can change: both versions' spans, an open end read as `now`. */
export function correctionSpan(
    old: { arrivedAt: Date; departedAt: Date | null } | null,
    next: { arrivedAt: Date; departedAt: Date | null } | null,
    now: Date = new Date(),
): Span {
    const versions = [old, next].filter((v): v is { arrivedAt: Date; departedAt: Date | null } => v !== null);
    return {
        from: new Date(Math.min(...versions.map(v => v.arrivedAt.getTime()))),
        to: new Date(Math.max(...versions.map(v => (v.departedAt ?? now).getTime()))),
    };
}
