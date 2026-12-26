import { NextRequest, NextResponse } from "next/server";
import { logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { saveBoardContact, EmergencyContactError } from "@/lib/emergencyContacts/service";
import { normalizeAddressInput, pickAddress, type StructuredAddress } from "@/lib/address";
import { apiError } from "@/lib/api-response";
import { refuseSelfGrant, SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { parseDateOnly } from "@/lib/time";
import { DENIED_MARK_REFUSAL } from "@/lib/membership/volunteerDesignation";
import type { EmergencyContact, OrgMembershipStatus } from "@/generated/prisma/client";

/** A deny committed between the pre-check and the membership row lock. */
class DeniedMarkError extends Error {}

function auditedContact(c: EmergencyContact | null) {
    return {
        emergencyContactName: c?.name ?? null,
        emergencyContactPhone: c?.phone ?? null,
        emergencyContactEmail: c?.email ?? null,
        emergencyContactRelationship: c?.relationship ?? null,
    };
}

/**
 * Admin edit of a household's own info (name, address, emergency contact).
 *
 * Distinct from the participant-level "assign household" flow — this edits the
 * household record itself, on behalf of a member, using admin privileges. Gated
 * to isSysadmin + board, and every edit is written to the audit log with before/
 * after snapshots since the actor is not a member of the household they touch.
 */
export const PATCH = withAuth<{ params: Promise<{ id: string }> }>(
    { roles: ['isSysadmin', 'isBoardMember'] },
    async (request: NextRequest, auth, { params }) => {
    try {
        const { id: idParam } = await params;
        const id = parseInt(idParam, 10);
        if (isNaN(id)) {
            return apiError("Invalid household ID", 400);
        }

        const existing = await prisma.household.findUnique({ where: { id } });
        if (!existing) {
            return apiError("Household not found", 404);
        }

        const body = await request.json();
        const isVolunteerFamily: unknown = body.isVolunteerFamily;
        const data: { name?: string } & Partial<StructuredAddress> = {};
        if (body.name !== undefined) {
            if (typeof body.name !== "string" || !body.name.trim()) {
                return apiError("Household name cannot be empty", 400);
            }
            data.name = body.name.trim();
        }
        Object.assign(data, normalizeAddressInput(body));

        const editsContact = body.emergencyContactName !== undefined || body.emergencyContactPhone !== undefined || body.emergencyContactEmail !== undefined;
        const editsHousehold = Object.keys(data).length > 0 || editsContact;

        // "Member since" lives on the household's Membership (1:1). Treat the date
        // as date-only: parse at UTC midnight and only act on a real change, so an
        // unchanged field re-sent by the form never writes a spurious audit row.
        // Both "member since" and the volunteer-only flag live on the household's
        // Membership (1:1); fetch it once if either is being edited.
        const editsMembership = (typeof body.memberSince === "string" && body.memberSince !== "") || typeof isVolunteerFamily === "boolean";
        const membership = editsMembership ? await prisma.orgMembership.findUnique({ where: { householdId: id } }) : null;

        let memberSinceChange: { orgMembershipId: number; oldValue: Date; newValue: Date } | null = null;
        if (typeof body.memberSince === "string" && body.memberSince !== "") {
            const parsed = parseDateOnly(`${body.memberSince}T00:00:00.000Z`);
            if (!parsed || isNaN(parsed.getTime())) {
                return apiError("Invalid Treehouse Member since date", 400);
            }
            // Org didn't exist before this date, so no membership can predate it.
            if (parsed.getTime() < Date.UTC(2023, 10, 1)) {
                return apiError("Treehouse Member since cannot be before Nov 1, 2023", 400);
            }
            if (!membership) {
                return apiError("Household has no membership record", 400);
            }
            if (membership.memberSince.toISOString().slice(0, 10) !== body.memberSince) {
                memberSinceChange = { orgMembershipId: membership.id, oldValue: membership.memberSince, newValue: parsed };
            }
        }

        // Volunteer-only household: reduced-fee volunteer family, flagged on the membership.
        let isVolunteerFamilyChange: { orgMembershipId: number; oldValue: boolean; newValue: boolean } | null = null;
        if (typeof isVolunteerFamily === "boolean") {
            if (!membership) {
                return apiError("Household has no membership record", 400);
            }
            if (membership.isVolunteerFamily !== isVolunteerFamily) {
                if (membership.status === "DENIED") return apiError(DENIED_MARK_REFUSAL, 409);
                isVolunteerFamilyChange = { orgMembershipId: membership.id, oldValue: membership.isVolunteerFamily, newValue: isVolunteerFamily };
            }
        }

        // The volunteer flag discounts the membership fee, so no actor may set it on their own household.
        if (isVolunteerFamilyChange && await refuseSelfGrant(prisma, auth.user.id, { householdId: id }, {
            table: "OrgMembership",
            attempted: { isVolunteerFamily: isVolunteerFamilyChange.newValue },
        })) {
            return apiError(SELF_GRANT_REFUSAL_MESSAGE, 403);
        }

        if (!editsHousehold && !memberSinceChange && !isVolunteerFamilyChange) {
            return apiError("No fields to update provided", 400);
        }

        const updated = await prisma.$transaction(async (tx) => {
            // The membership row before the household row, the order archiving takes them in.
            const [locked] = await tx.$queryRaw<{ status: OrgMembershipStatus }[]>`SELECT status FROM "OrgMembership" WHERE "householdId" = ${id} FOR UPDATE`;
            if (isVolunteerFamilyChange && locked?.status === "DENIED") throw new DeniedMarkError();
            await lockLiveHouseholds(tx, [id]);

            const written = Object.keys(data).length > 0
                ? await tx.household.update({ where: { id }, data })
                : existing;

            // Refuses a half-filled contact, a malformed email, and one who is a member of this household.
            const contact = editsContact
                ? await saveBoardContact(tx, id, { name: body.emergencyContactName, phone: body.emergencyContactPhone, email: body.emergencyContactEmail })
                : null;

            if (Object.keys(data).length > 0 || contact) {
                await tx.auditLog.create({
                    data: {
                        actorId: auth.user.id,
                        action: "EDIT",
                        tableName: "Household",
                        affectedEntityId: id,
                        oldData: {
                            name: existing.name,
                            ...pickAddress(existing),
                            ...(contact && auditedContact(contact.before)),
                        },
                        newData: { ...data, ...(contact && auditedContact(contact.saved)) },
                    }
                });
            }

            // Separate audit row for the membership edit — a legible before/after of the
            // join date on its own record, rather than folded into the Household row.
            if (memberSinceChange) {
                await tx.orgMembership.update({
                    where: { id: memberSinceChange.orgMembershipId },
                    data: { memberSince: memberSinceChange.newValue },
                });
                await tx.auditLog.create({
                    data: {
                        actorId: auth.user.id,
                        action: "EDIT",
                        tableName: "OrgMembership",
                        affectedEntityId: memberSinceChange.orgMembershipId,
                        secondaryAffectedEntity: id,
                        oldData: { memberSince: memberSinceChange.oldValue },
                        newData: { memberSince: memberSinceChange.newValue },
                    }
                });
            }

            if (isVolunteerFamilyChange) {
                await tx.orgMembership.update({
                    where: { id: isVolunteerFamilyChange.orgMembershipId },
                    data: { isVolunteerFamily: isVolunteerFamilyChange.newValue },
                });
                await tx.auditLog.create({
                    data: {
                        actorId: auth.user.id,
                        action: "EDIT",
                        tableName: "OrgMembership",
                        affectedEntityId: isVolunteerFamilyChange.orgMembershipId,
                        secondaryAffectedEntity: id,
                        oldData: { isVolunteerFamily: isVolunteerFamilyChange.oldValue },
                        newData: { isVolunteerFamily: isVolunteerFamilyChange.newValue },
                    }
                });
            }
            return written;
        });

        return NextResponse.json({ household: updated });
    } catch (error) {
        if (error instanceof ArchivedHouseholdError) return apiError(error.message, error.status);
        if (error instanceof DeniedMarkError) return apiError(DENIED_MARK_REFUSAL, 409);
        if (error instanceof EmergencyContactError) {
            return apiError(error.message, 400);
        }
        await logBackendError(error, "PATCH /api/membership-ops/households/[id]");
        return apiError("Failed to update household", 500);
    }
});
