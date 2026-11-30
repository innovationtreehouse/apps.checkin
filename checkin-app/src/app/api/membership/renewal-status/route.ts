import prisma from "@/lib/prisma";
import { nextBoundary } from "@/lib/membership/renewal";
import { isNotRenewingRenewal } from "@/lib/membership/notRenewing";
import { handler, unauthorized } from "@/security/handler";

export const dynamic = "force-dynamic";

/**
 * Drives the login-time renewal banner. Returns whether the caller is a household
 * lead whose household has an open renewal awaiting confirmation, plus the due date
 * and whether the household has said it won't renew into that renewal's year.
 * Renewal is lead-driven, so only leads see the nudge.
 */
export const GET = handler("GET /api/membership/renewal-status", async ({ auth }) => {
    if (auth.type !== "session") throw unauthorized();

    const user = await prisma.person.findUnique({
        where: { id: auth.user.id },
        select: { householdId: true, isHouseholdLead: true },
    });
    if (!user?.householdId) return { RenewalStatus: { renewalDue: false } };

    if (!user.isHouseholdLead) return { RenewalStatus: { renewalDue: false } };

    const open = await prisma.orgMembershipProcess.findFirst({
        where: { kind: "RENEWAL", status: "PENDING_RENEWAL", orgMembership: { householdId: user.householdId } },
        select: { kind: true, createdAt: true, orgMembership: { select: { notRenewingYear: true } } },
    });
    if (!open) return { RenewalStatus: { renewalDue: false } };

    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    // Due at the boundary the renewal was opened for, which stays put once it passes.
    const boundary = settings?.orgMembershipYearBoundary;
    const dueDate = boundary ? nextBoundary(boundary, open.createdAt).toISOString().slice(0, 10) : null;
    const notRenewing = isNotRenewingRenewal(open, open.orgMembership?.notRenewingYear ?? null, boundary);

    return { RenewalStatus: { renewalDue: true, dueDate, notRenewing } };
});
