import { handler } from "@/security/handler";
import { runsReservableBy } from "@/security/access-resolvers";
import prisma from "@/lib/prisma";

// The runs the caller may reserve on: the move picker's targets.
export const GET = handler('GET /api/programs/reservation-staffed', async ({ auth }) => {
    const runs = await runsReservableBy(auth);
    const rows = await prisma.program.findMany({
        where: runs === 'every' ? {} : { id: { in: [...runs] } },
        select: { id: true, name: true, phase: true, reservationsEnabled: true, confirmationDeadline: true },
        orderBy: { name: 'asc' },
    });
    return { Program: rows };
});
