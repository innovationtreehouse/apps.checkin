import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { handler, ApiResponseError } from "@/security/handler";
import { UNCLAIMED_HOUSEHOLD_WHERE } from "@/lib/household/filters";

export const dynamic = 'force-dynamic';

export const GET = handler(
    'GET /api/membership-audit/unclaimed-households',
    async () => {
        try {
            // A lead has an email to chase, but no lead has signed in with Google yet.
            // Mirrors the unclaimedHouseholds nav count in /api/nav/todo-counts —
            // shared predicate so the list and the badge can't drift.
            const households = await prisma.household.findMany({
                where: UNCLAIMED_HOUSEHOLD_WHERE,
                select: {
                    id: true,
                    name: true,
                    householdMembers: { select: { id: true, name: true, email: true } },
                },
            });

            const result = households.map(h => ({
                id: h.id,
                name: h.name
                    || h.householdMembers.find(p => p.name)?.name
                    || `Household #${h.id}`,
                members: h.householdMembers
                    .filter(p => p.email !== null)
                    .map(p => ({ id: p.id, name: p.name, email: p.email }))
            }));

            return { UnclaimedHousehold: result };
        } catch (error) {
            logger.error("Failed to fetch unclaimed households:", error);
            await logBackendError(error, "GET /api/membership-audit/unclaimed-households");
            throw new ApiResponseError(500, "Failed to fetch unclaimed households");
        }
    }
);
