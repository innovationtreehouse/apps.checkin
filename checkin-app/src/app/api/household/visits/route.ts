import prisma from "@/lib/prisma";
import { badRequest, handler, unauthorized } from "@/security/handler";

const DAY_MS = 24 * 60 * 60 * 1000;

export const GET = handler('GET /api/household/visits', async ({ req, auth }) => {
    if (auth.type !== 'session') throw unauthorized();
    const userId = auth.user.id;

    const { searchParams } = new URL(req.url);
    const filterDateStr = searchParams.get('date');

    let startDate: Date;
    let endDate: Date;

    if (filterDateStr) {
        // The date-only filter parses to UTC midnight, so shift the window in UTC
        // too — getDate/setDate read local fields and skew the bounds by the
        // server's DST offset across a transition.
        const baseMs = new Date(filterDateStr).getTime();
        if (Number.isNaN(baseMs)) throw badRequest("Invalid date");
        startDate = new Date(baseMs - 7 * DAY_MS);
        endDate = new Date(baseMs + 7 * DAY_MS);
    } else {
        endDate = new Date();
        startDate = new Date();
        startDate.setDate(endDate.getDate() - 7);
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
            arrivedAt: {
                gte: startDate,
                lte: endDate
            }
        },
        orderBy: { arrivedAt: 'desc' },
        include: {
            person: { select: { id: true, name: true } },
            event: { select: { id: true, name: true } }
        }
    });

    return { Visit: visits };
});
