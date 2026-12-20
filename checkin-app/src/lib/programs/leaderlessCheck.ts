import prisma from "@/lib/prisma";
import { message, withTimeout, type ConfigCheck } from "@/lib/configHealth";

const ID = "programs-without-leader";
const LABEL = "Programs or sessions with no leader";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The System status row counting programs and sessions with no leader; any count above 0 is a gap. */
export async function leaderlessProgramsCheck(): Promise<ConfigCheck> {
    try {
        // Raw SQL: the schema makes both columns required, so Prisma cannot filter them on null.
        const [{ programs, sessions }] = await withTimeout(prisma.$queryRaw<{ programs: number; sessions: number }[]>`
            SELECT (SELECT count(*)::int FROM "Program" WHERE "leadMentorId" IS NULL) AS programs,
                   (SELECT count(*)::int FROM "ProgramInstance" WHERE "leadMentorId" IS NULL) AS sessions`, "The program leader count");
        const counts = `${plural(programs, "program")}, ${plural(sessions, "session")}`;
        const ok = programs === 0 && sessions === 0;
        return { id: ID, label: LABEL, ok, detail: ok ? counts : `${counts} have no leader. Name a leader on each.` };
    } catch (err) {
        return { id: ID, label: LABEL, ok: false, detail: `Could not count them: ${message(err)}.` };
    }
}
