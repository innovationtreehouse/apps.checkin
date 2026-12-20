import { handler } from "@/security/handler";
import { runsReservableBy } from "@/security/access-resolvers";
import prisma from "@/lib/prisma";

// The runs the caller may reserve on, and whether each run's reminder schedule is saved: the move picker's targets.
export const GET = handler('GET /api/programs/reservation-staffed', async ({ auth }) => {
    const runs = await runsReservableBy(auth);
    const rows = await prisma.program.findMany({
        where: runs === 'every' ? {} : { id: { in: [...runs] } },
        select: { id: true, name: true, phase: true, reservationsEnabled: true, confirmationDeadline: true, confirmationRemindersSetAt: true },
        orderBy: { name: 'asc' },
    });
    return {
        Program: rows.map(({ id, name, phase, reservationsEnabled, confirmationDeadline }) => ({ id, name, phase, reservationsEnabled, confirmationDeadline })),
        ProgramReservationSetup: rows.map(r => ({ programId: r.id, remindersSaved: r.confirmationRemindersSetAt !== null })),
    };
});
