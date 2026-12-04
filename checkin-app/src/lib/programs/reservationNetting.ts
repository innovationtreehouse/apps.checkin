/**
 * Reduces one person's unsent reservation notices to the net change the
 * household's nightly summary reports. Pure and client-safe.
 */

export type NoticeKind = "RESERVED" | "RELEASED";

export type Notice = { programId: number; kind: NoticeKind; createdAt: Date };

export type NetChange =
    | { kind: "reserved"; programId: number }
    | { kind: "released"; programId: number }
    | { kind: "moved"; fromProgramId: number; toProgramId: number };

/**
 * The net change from where the person stood before the first notice to where
 * they stand after the last. A run's first notice says whether they held it
 * before (a release means they did); its last says whether they hold it now.
 * One run lost and one gained reads as a move; anything else is listed run by run.
 */
export function netReservationChanges(notices: readonly Notice[]): NetChange[] {
    const ordered = [...notices].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const runs = new Map<number, { heldBefore: boolean; holdsNow: boolean }>();
    for (const notice of ordered) {
        const run = runs.get(notice.programId);
        const holds = notice.kind === "RESERVED";
        if (run) run.holdsNow = holds;
        else runs.set(notice.programId, { heldBefore: !holds, holdsNow: holds });
    }

    const released: number[] = [];
    const reserved: number[] = [];
    for (const [programId, { heldBefore, holdsNow }] of runs) {
        if (heldBefore && !holdsNow) released.push(programId);
        if (!heldBefore && holdsNow) reserved.push(programId);
    }

    if (released.length === 1 && reserved.length === 1) {
        return [{ kind: "moved", fromProgramId: released[0], toProgramId: reserved[0] }];
    }
    return [
        ...released.map((programId): NetChange => ({ kind: "released", programId })),
        ...reserved.map((programId): NetChange => ({ kind: "reserved", programId })),
    ];
}
