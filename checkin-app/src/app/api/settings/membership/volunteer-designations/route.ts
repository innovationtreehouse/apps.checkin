import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { apiError } from "@/lib/api-response";
import { isSignInVerified } from "@/lib/person/filters";
import { canonicalizeEmail } from "@/lib/emailNormalize";
import { handler } from "@/security/handler";
import { refuseSelfGrant, SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { personActor, recordAudit } from "@/lib/auditActor";
import { DENIED_MARK_REFUSAL, DeniedMarkError } from "@/lib/membership/volunteerDesignation";
import type { OrgMembershipStatus } from "@/generated/prisma/client";

export const dynamic = "force-dynamic";

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** GET — list all volunteer email designations.
 *  Registry-governed: admission anyRole sysadmin/board; envelope 'designations'.
 *  Designation email is pii — covered by the admin band, stripped for any
 *  future role a view adds. */
export const GET = handler('GET /api/settings/membership/volunteer-designations', async () => {
    const designations = await prisma.volunteerDesignation.findMany({ orderBy: { createdAt: "desc" } });
    return { VolunteerDesignation: designations };
});

/**
 * POST — designate a volunteer household. Body: { email, confirmHouseholdId? }.
 *
 * Only a person whose address is sign-in-verified counts as its holder. When one
 * such person's household has a membership, the address is never stored: only a
 * confirm naming that household sets its OrgMembership.isVolunteerFamily (audited).
 * Otherwise the address is stored as a designation, the membership fee preload. Every
 * response lists every person on file with the address, verified or not, so the
 * Board sees who else holds it.
 */
export const POST = withAuth({ roles: ["isSysadmin", "isBoardMember"] }, async (req, auth) => {
    let body: { email?: string; confirmHouseholdId?: number };
    try {
        body = await req.json();
    } catch {
        return apiError("Invalid JSON", 400);
    }
    // Store the canonical inbox key, the same key matchesVolunteerDesignation
    // matches on — otherwise the @unique column guards a key nobody reads and
    // variants of one inbox (plus-tag, Gmail dots) become separate designations.
    const email = body.email ? canonicalizeEmail(body.email) : undefined;
    if (!email || !emailRegex.test(email)) {
        return apiError("A valid email is required", 400);
    }

    // A designation discounts the household's membership fee, so no actor may designate
    // themselves or anyone in their own household.
    if (await refuseSelfGrant(prisma, auth.user.id, { email }, { table: "VolunteerDesignation", attempted: { email } })) {
        return apiError(SELF_GRANT_REFUSAL_MESSAGE, 403);
    }

    // ponytail: O(n) scan over people with an email, no indexed canonical column
    // — same tradeoff as volunteer-memberships, fine at this org's scale.
    const people = await prisma.person.findMany({
        where: { email: { not: null }, ...IN_LIVE_HOUSEHOLD },
        select: {
            name: true,
            email: true,
            _count: { select: { accounts: true } },
            household: { select: { id: true, name: true, orgMembership: { select: { id: true, status: true, isVolunteerFamily: true } } } },
        },
    });
    const holders = people.filter((p) => canonicalizeEmail(p.email!) === email);
    const matches = holders.map((p) => ({
        personName: p.name,
        householdId: p.household.id,
        householdName: p.household.name,
        hasMembership: p.household.orgMembership !== null,
        isVolunteerFamily: p.household.orgMembership?.isVolunteerFamily ?? false,
        signInVerified: isSignInVerified(p),
    }));
    const confirmable = holders.filter((p) => p.household.orgMembership && isSignInVerified(p));

    if (confirmable.length > 0) {
        if (new Set(confirmable.map((p) => p.household.id)).size > 1) {
            return NextResponse.json(
                { error: "This email matches people in more than one household. Set the volunteer checkbox on the household instead.", matches },
                { status: 409 },
            );
        }
        const { name: personName, household } = confirmable[0];
        const { id: householdId, name: householdName, orgMembership } = household;
        const membership = orgMembership!;
        if (membership.status === "DENIED") return apiError(DENIED_MARK_REFUSAL, 409);
        if (body.confirmHouseholdId === undefined) {
            return NextResponse.json({
                requiresConfirmation: true,
                match: { personName, householdId, householdName, isVolunteerFamily: membership.isVolunteerFamily },
                matches,
            });
        }
        if (body.confirmHouseholdId !== householdId) {
            return apiError("This email no longer matches that household. Look it up again.", 409);
        }
        try {
            await prisma.$transaction(async (tx) => {
                const [locked] = await tx.$queryRaw<{ status: OrgMembershipStatus }[]>`SELECT status FROM "OrgMembership" WHERE id = ${membership.id} FOR UPDATE`;
                if (locked?.status === "DENIED") throw new DeniedMarkError();
                await lockLiveHouseholds(tx, [householdId]);
                await tx.orgMembership.update({ where: { id: membership.id }, data: { isVolunteerFamily: true } });
                await tx.auditLog.create({
                    data: {
                        actorId: auth.user.id,
                        action: "EDIT",
                        tableName: "OrgMembership",
                        affectedEntityId: membership.id,
                        secondaryAffectedEntity: householdId,
                        oldData: { isVolunteerFamily: membership.isVolunteerFamily },
                        newData: { isVolunteerFamily: true },
                    },
                });
            });
        } catch (error) {
            if (error instanceof ArchivedHouseholdError) return apiError(error.message, error.status);
            if (error instanceof DeniedMarkError) return apiError(DENIED_MARK_REFUSAL, 409);
            throw error;
        }
        return NextResponse.json({ household: { id: householdId, name: householdName }, isVolunteerFamily: true, matches });
    }

    // Canonicalize both sides: rows stored before canonicalization still dedupe.
    const all = await prisma.volunteerDesignation.findMany();
    const existing = all.find((d) => canonicalizeEmail(d.email) === email);
    if (existing) return NextResponse.json({ designation: existing, warning: "This email is already designated.", matches });

    const designation = await prisma.$transaction(async (tx) => {
        const created = await tx.volunteerDesignation.create({ data: { email, createdById: auth.user.id } });
        await tx.auditLog.create({
            data: {
                actorId: auth.user.id,
                action: "CREATE",
                tableName: "VolunteerDesignation",
                affectedEntityId: created.id,
                newData: { email },
            },
        });
        return created;
    });
    return NextResponse.json({ designation, matches }, { status: 201 });
});

/** DELETE — remove a designation, audited. Query: ?id=<n>. */
export const DELETE = withAuth({ roles: ["isSysadmin", "isBoardMember"] }, async (req, auth) => {
    const id = parseInt(new URL(req.url).searchParams.get("id") || "", 10);
    if (isNaN(id)) return apiError("id is required", 400);
    await prisma.$transaction(async (tx) => {
        const designation = await tx.volunteerDesignation.findUnique({ where: { id } });
        if (!designation) return;
        const { count } = await tx.volunteerDesignation.deleteMany({ where: { id } });
        if (!count) return;
        await recordAudit(tx, personActor(auth.user.id), {
            action: "DELETE",
            tableName: "VolunteerDesignation",
            affectedEntityId: id,
            oldData: { email: designation.email },
        });
    });
    return NextResponse.json({ success: true });
});
