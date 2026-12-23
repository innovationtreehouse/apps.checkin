import { resolveDisplayTimezone } from "@/lib/appSettings";
import prisma from "@/lib/prisma";
import { parseDateOnly } from "@/lib/time";
import { arrivedInPastDays, arrivedWithinWeekOf } from "@/lib/visit/filters";
import { badRequest, handler, unauthorized } from "@/security/handler";

export const GET = handler('GET /api/household/visits', async ({ req, auth }) => {
    if (auth.type !== 'session') throw unauthorized();
    const userId = auth.user.id;

    const { searchParams } = new URL(req.url);
    const day = parseDateOnly(searchParams.get('date'));
    if (day && Number.isNaN(day.getTime())) throw badRequest("Invalid date");

    const timeZone = await resolveDisplayTimezone();
    const arrivedAt = day ? arrivedWithinWeekOf(day, timeZone) : arrivedInPastDays(7, new Date(), timeZone);

    const user = await prisma.person.findUnique({
        where: { id: userId },
        select: { householdId: true }
    });

    if (!user || !user.householdId) {
        return { Visit: [] };
    }

    const visits = await prisma.visit.findMany({
        where: {
            person: {
                householdId: user.householdId
            },
            deletedAt: null,
            arrivedAt
        },
        orderBy: { arrivedAt: 'desc' },
        include: {
            person: { select: { id: true, name: true } },
            event: { select: { id: true, name: true } }
        }
    });

    return { Visit: visits };
});
