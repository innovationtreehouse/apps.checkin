import type { Visit } from "@/generated/prisma/client";
import { intervalsOverlap, type Interval } from "@/lib/attendanceConflicts";
import { isUnchangedTime } from "@/lib/visitTimes";

type MarkedVisit = Pick<Visit, "arrivedAt" | "departedAt" | "arrivedVia" | "associatedEventId">;

/**
 * What an Absent mark does to the person's live visits on the session. Any open one
 * refuses the whole mark: it is the live record of who is in the building. A badged
 * visit proves the person was there, so it is only detached and still counts toward
 * facility hours; every other visit is tombstoned.
 */
export function judgeAbsent<V extends MarkedVisit>(visits: V[]): { ok: false } | { ok: true; detach: V[]; tombstone: V[] } {
    if (visits.some(v => !v.departedAt)) return { ok: false };
    return {
        ok: true,
        detach: visits.filter(v => v.arrivedVia === "SCANNER"),
        tombstone: visits.filter(v => v.arrivedVia !== "SCANNER"),
    };
}

export type PresentMark<V> =
    | { outcome: "left_open" }
    | { outcome: "linked"; visit: V }
    | { outcome: "corrected"; visit: V; arrivalMoved: boolean }
    | { outcome: "created" };

/** What a saved Present mark did. Only "corrected" and "created" use the typed times. */
export type PresentOutcome = PresentMark<unknown>["outcome"];

/**
 * What a Present mark does, given all the person's live visits. A visit on the session
 * wins over one that only covers it, and an open one wins over a closed one, because
 * only the kiosk or the nightly close ends an open visit. An unlinked visit covers the
 * session when it is badged and overlaps the session, or is open and overlaps the marked times.
 */
export function judgePresent<V extends MarkedVisit>(
    visits: V[],
    session: { id: number; startAt: Date; endAt: Date },
    marked: Interval,
): PresentMark<V> {
    const onSession = visits.filter(v => v.associatedEventId === session.id);
    if (onSession.some(v => !v.departedAt)) return { outcome: "left_open" };
    if (onSession.length > 0) {
        const visit = onSession[0];
        // The form is minute-precision, so an arrival moved only by seconds is the stored one echoed back.
        // ponytail: minute granularity, tighten if a finer-grained caller ever needs it.
        return { outcome: "corrected", visit, arrivalMoved: !isUnchangedTime(marked.arrivedAt, visit.arrivedAt) };
    }

    const sessionTimes = { arrivedAt: session.startAt, departedAt: session.endAt };
    const covering = visits.find(v => v.associatedEventId === null && (
        (v.arrivedVia === "SCANNER" && intervalsOverlap(v, sessionTimes)) ||
        (!v.departedAt && intervalsOverlap(v, marked))
    ));
    return covering ? { outcome: "linked", visit: covering } : { outcome: "created" };
}
