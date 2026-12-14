import prisma from "@/lib/prisma";
import { personActor, recordAudit } from "@/lib/auditActor";
import { membershipYearLabel, membershipYearOf } from "@/lib/programYear";
import { ApiResponseError, badRequest, notFound } from "@/security/handler";

/**
 * The Board's temporary list of paid joining applications and renewals with no
 * `appliesToYear`, and the action that sets one (docs/in-design/membership-process-year.md,
 * "The order fill"). The Board picks each year; nothing here works one out.
 */

const PAID_WITHOUT_YEAR = {
    kind: { in: ["INITIAL" as const, "RENEWAL" as const] },
    paidAt: { not: null },
    appliesToYear: null,
};

export type ApplicationWithNoYear = {
    id: number;
    kind: "INITIAL" | "RENEWAL";
    paidAt: Date;
    shopifyOrderId: string | null;
    orgMembership: { household: { id: number; name: string } } | null;
};

export async function listApplicationsWithNoYear(): Promise<ApplicationWithNoYear[]> {
    const rows = await prisma.orgMembershipProcess.findMany({
        where: PAID_WITHOUT_YEAR,
        select: { id: true, kind: true, paidAt: true, shopifyOrderId: true, orgMembership: { select: { household: { select: { id: true, name: true } } } } },
        orderBy: { paidAt: "asc" },
    });
    return rows.flatMap((r) => (r.paidAt && (r.kind === "INITIAL" || r.kind === "RENEWAL") ? [{ ...r, kind: r.kind, paidAt: r.paidAt }] : []));
}

/**
 * The years the Board may set: every ended year with a variant row, plus the years the
 * membership settings screen offers (the year in progress and the next, each where its
 * variant is set). Earliest first; empty when no boundary is set.
 */
export async function offeredYears(now: Date): Promise<number[]> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const boundary = settings?.orgMembershipYearBoundary;
    if (!boundary) return [];
    const nextYear = membershipYearOf(boundary, now) + 1;
    const rows = await prisma.membershipYearVariant.findMany({
        where: { membershipYear: { lte: nextYear } },
        select: { membershipYear: true },
        orderBy: { membershipYear: "asc" },
    });
    return rows.map((r) => r.membershipYear);
}

/** Sets the year on one listed application, with an audit row naming the Board member. */
export async function setApplicationYear(processId: number, year: number, actorId: number, now: Date): Promise<{ id: number; appliesToYear: number }> {
    const years = await offeredYears(now);
    if (!years.includes(year)) {
        const choices = years.length ? years.map(membershipYearLabel).join(", ") : "none, because no membership year boundary is set";
        throw badRequest(`${year} isn't a year you can set. The years you can set are: ${choices}.`);
    }
    const actor = personActor(actorId);

    return prisma.$transaction(async (tx) => {
        const { count } = await tx.orgMembershipProcess.updateMany({ where: { id: processId, ...PAID_WITHOUT_YEAR }, data: { appliesToYear: year } });
        if (count === 0) {
            const row = await tx.orgMembershipProcess.findUnique({ where: { id: processId }, select: { appliesToYear: true } });
            if (!row) throw notFound(`Application #${processId} was not found.`);
            if (row.appliesToYear !== null) {
                throw new ApiResponseError(409, `Application #${processId} already has the year ${membershipYearLabel(row.appliesToYear)}. Reload the list.`);
            }
            throw new ApiResponseError(409, `Application #${processId} is not a paid joining application or renewal. Reload the list.`);
        }
        await recordAudit(tx, actor, {
            action: "EDIT",
            tableName: "OrgMembershipProcess",
            affectedEntityId: processId,
            oldData: { appliesToYear: null },
            newData: { appliesToYear: year, source: "Applications with no year" },
        });
        return { id: processId, appliesToYear: year };
    });
}
