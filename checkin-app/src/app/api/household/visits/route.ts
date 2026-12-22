import type { Prisma } from "@/generated/prisma/client";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import prisma from "@/lib/prisma";
import { arrivedWithinWeekOf } from "@/lib/visit/filters";
import { badRequest, handler, unauthorized } from "@/security/handler";

export const GET = handler('GET /api/household/visits', async ({ req, auth }) => {
    if (auth.type !== 'session') throw unauthorized();
    const userId = auth.user.id;

    const { searchParams } = new URL(req.url);
    const filterDateStr = searchParams.get('date');

    let arrivedAt: Prisma.DateTimeFilter;

    if (filterDateStr) {
        const day = new Date(filterDateStr);
        if (Number.isNaN(day.getTime())) throw badRequest("Invalid date");
        arrivedAt = arrivedWithinWeekOf(day, await resolveDisplayTimezone());
    } else {
        const endDate = new Date();
        const startDate = new Date(endDate);
        startDate.setDate(endDate.getDate() - 7);
        arrivedAt = { gte: startDate, lte: endDate };
    }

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
