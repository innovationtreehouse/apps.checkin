import type { Prisma } from "@/generated/prisma/client";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import prisma from "@/lib/prisma";
import { arrivedWithinWeekOf } from "@/lib/visit/filters";
import { handler, unauthorized } from "@/security/handler";

// Registry-governed (GET /api/profile/visits): admission 'authenticated';
// view grants their_own:personal only — arrivedAt/departedAt (personal tier)
// are visible solely on the caller's OWN rows. The select includes personId
// because the Visit their_own binding keys on row.personId: without it the
// scope fails closed and the timestamps strip (over-restriction, not a leak).
export const GET = handler('GET /api/profile/visits', async ({ req, auth }) => {
    // Defense in depth: the registry admission gate already requires a
    // session; keep the in-handler check anyway.
    if (auth.type !== 'session') throw unauthorized();
    const userId = auth.user.id;

    const { searchParams } = new URL(req.url);
    const filterDateStr = searchParams.get('date');

    let arrivedAt: Prisma.DateTimeFilter;

    if (filterDateStr) {
        const day = new Date(filterDateStr);
        arrivedAt = arrivedWithinWeekOf(day, await resolveDisplayTimezone());
    } else {
        const endDate = new Date();
        const startDate = new Date(endDate);
        startDate.setDate(endDate.getDate() - 14);
        arrivedAt = { gte: startDate, lte: endDate };
    }

    // Row filter (security-critical, enforced in the query): own rows
    // only, not-deleted, within the date window.
    const visits = await prisma.visit.findMany({
        where: {
            personId: userId,
            deletedAt: null,
            arrivedAt
        },
        orderBy: { arrivedAt: 'desc' },
        select: {
            id: true,
            personId: true,
            arrivedAt: true,
            departedAt: true,
            event: { select: { name: true } }
        }
    });

    return { Visit: visits };
});
