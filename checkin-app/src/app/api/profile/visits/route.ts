import { resolveDisplayTimezone } from "@/lib/appSettings";
import prisma from "@/lib/prisma";
import { parseDateOnly } from "@/lib/time";
import { arrivedInPastDays, arrivedWithinWeekOf } from "@/lib/visit/filters";
import { badRequest, handler, unauthorized } from "@/security/handler";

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
    const day = parseDateOnly(searchParams.get('date'));
    if (day && Number.isNaN(day.getTime())) throw badRequest("Invalid date");

    const timeZone = await resolveDisplayTimezone();
    const arrivedAt = day ? arrivedWithinWeekOf(day, timeZone) : arrivedInPastDays(14, new Date(), timeZone);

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
