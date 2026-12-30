import prisma from "@/lib/prisma";
import { handler } from "@/security/handler";
import { visitLogFilter } from "../visitLog";

// How many visits the visit log lists under the same view, search and dates.
export const GET = handler('GET /api/facility/visits/count', async ({ req }) => {
    const { where } = await visitLogFilter(new URL(req.url).searchParams);
    return { VisitCount: { total: await prisma.visit.count({ where }) } };
});
