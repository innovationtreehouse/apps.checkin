import { NextResponse } from "next/server";
import { logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import type { TxClient } from "@/lib/db-client";
import { addHouseholdLead, removeHouseholdLead, HouseholdLeadAgeUnknownError, HouseholdLeadLimitError, HouseholdLeadYouthError, HouseholdLeadDeniedError, LEAD_WITH_EMAIL_REQUIRED } from "@/lib/household/leads";
import { apiError } from "@/lib/api-response";
import { findSelfGrantRefusal, recordSelfGrantRefusal, type GrantAttempt, type SelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import { ArchivedHouseholdError } from "@/lib/household/archiveGuard";
import { personActor, recordAudit } from "@/lib/auditActor";
import { settleAfterEvent } from "@/lib/membership/settleHouseholdBg";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

/** A board member or sysadmin acting on a household other than their own. */
function actsFromOps(user: { isSysadmin: boolean; isBoardMember: boolean; householdId: number | null } | null, targetHouseholdId: number | null): boolean {
    return !!user && hasAnyRole(user, SYSADMIN_OR_BOARD) && user.householdId !== targetHouseholdId;
}

/** The actor shares the target's household, found under its lock; recorded after the rollback. */
class SelfGrantLeadError extends Error {
    constructor(public readonly refusal: SelfGrantRefusal) {
        super("own household");
    }
}

const OWN_HOUSEHOLD_LEAD = "You cannot make yourself or someone in your own household a lead — someone outside your household must.";
const OWN_HOUSEHOLD_LEAD_REMOVAL = "Only a lead of your own household can remove one of its leads; your Board or sysadmin role applies to other households.";
const NOT_A_LEAD_REMOVAL = "Only household leads, board members, or sysadmins can remove leads";
const LEAD_ATTEMPT: GrantAttempt = { table: "Person", attempted: { isHouseholdLead: true } };

export const POST = withAuth(
    {},
    async (req, auth) => {
        try {
            const userId = auth.user.id;

            const body = await req.json();
            const { personId } = body;

            if (!personId) {
                return apiError("Participant ID is required", 400);
            }

            const user = await prisma.person.findUnique({
                where: { id: userId },
                select: { isSysadmin: true, isBoardMember: true, isHouseholdLead: true, householdId: true }
            });

            const targetMember = await prisma.person.findUnique({ where: { id: personId } });

            // Board members and sysadmins set a lead on any household but their own (e.g.
            // fixing a leadless household imported without a primary contact); the
            // self-grant check below refuses, and records, an attempt on their own.
            // Anyone else gets one refusal for a missing person and for another household's,
            // so the answer never shows which ids exist.
            const isSysAdminOrBoard = hasAnyRole(user ?? undefined, SYSADMIN_OR_BOARD);
            const isLeadOfTarget = !!targetMember && !!user?.isHouseholdLead && user.householdId === targetMember.householdId;
            if (!isSysAdminOrBoard && !isLeadOfTarget) {
                return apiError("Only household leads, board members, or sysadmins can promote household members", 403);
            }
            if (!targetMember) {
                return apiError("Participant not found", 404);
            }
            const targetHouseholdId = targetMember.householdId;

            // A lead promotes within their own household; the board and sysadmin path
            // into any other household may not reach the actor's own.
            const subject = { personId, householdId: targetHouseholdId };
            const selfGrant = isLeadOfTarget ? null : await findSelfGrantRefusal(prisma, userId, subject, LEAD_ATTEMPT);
            if (selfGrant) {
                await recordSelfGrantRefusal(prisma, selfGrant);
                return apiError(OWN_HOUSEHOLD_LEAD, 403);
            }

            // Re-read under the Household lock, so an actor who joined the household since the check above is refused.
            const recheckSelfGrant = isLeadOfTarget ? undefined : async (tx: TxClient) => {
                const lockedRefusal = await findSelfGrantRefusal(tx, userId, subject, LEAD_ATTEMPT);
                if (lockedRefusal) throw new SelfGrantLeadError(lockedRefusal);
            };

            const newLead = { householdId: targetHouseholdId, personId };
            const created = await prisma.$transaction(async (tx) => {
                const { created } = await addHouseholdLead(tx, targetHouseholdId, personId, recheckSelfGrant);
                if (created) {
                    await recordAudit(tx, personActor(userId), {
                        action: "CREATE",
                        tableName: "Person",
                        affectedEntityId: personId,
                        secondaryAffectedEntity: targetHouseholdId,
                        newData: { ...newLead, isHouseholdLead: true },
                    });
                }
                return created;
            });

            if (!created) {
                return NextResponse.json({ message: "This household member is already a lead" }, { status: 200 });
            }
            // A lead who already holds a current check can qualify the household's waiting application.
            await settleAfterEvent(targetHouseholdId, "lead promotion", {}, { personId });

            return NextResponse.json({ lead: newLead, message: "Household member promoted to lead successfully." }, { status: 200 });

        } catch (error: unknown) {
            if (error instanceof SelfGrantLeadError) {
                await recordSelfGrantRefusal(prisma, error.refusal);
                return apiError(OWN_HOUSEHOLD_LEAD, 403);
            }
            if (error instanceof ArchivedHouseholdError) return apiError(error.message, error.status);
            if (error instanceof HouseholdLeadLimitError) {
                return apiError(error.message, 400);
            }
            if (error instanceof HouseholdLeadYouthError || error instanceof HouseholdLeadAgeUnknownError) {
                return apiError(error.message, 400);
            }
            if (error instanceof HouseholdLeadDeniedError) {
                await raiseDeniedHouseholdActivity({ householdId: error.householdId, personId: error.personId, what: "household lead promotion refused" });
                return apiError(error.message, 409);
            }
            await logBackendError(error, "POST /api/household/lead");
            return apiError("Internal Server Error", 500);
        }
    }
);

export const DELETE = withAuth(
    {},
    async (req, auth) => {
        try {
            const userId = auth.user.id;

            const body = await req.json();
            const { personId } = body;

            if (!personId) {
                return apiError("Participant ID is required", 400);
            }

            const user = await prisma.person.findUnique({
                where: { id: userId },
                select: { isSysadmin: true, isBoardMember: true, isHouseholdLead: true, householdId: true }
            });

            const targetMember = await prisma.person.findUnique({
                where: { id: personId },
                select: { householdId: true, isHouseholdLead: true }
            });
            // Anyone but the Board and sysadmins gets one refusal for a missing person and for
            // another household's, so the answer never shows which ids exist.
            const isSysAdminOrBoard = hasAnyRole(user ?? undefined, SYSADMIN_OR_BOARD);
            if (!targetMember) {
                return isSysAdminOrBoard ? apiError("Participant not found", 404) : apiError(NOT_A_LEAD_REMOVAL, 403);
            }
            const targetHouseholdId = targetMember.householdId;

            // Board members and sysadmins remove a lead on any household but their own;
            // in their own household only a lead does.
            const actsAsOps = actsFromOps(user, targetHouseholdId);
            const isLeadOfTarget = !!user?.isHouseholdLead && user.householdId === targetHouseholdId;
            if (!actsAsOps && !isLeadOfTarget) {
                return apiError(isSysAdminOrBoard ? OWN_HOUSEHOLD_LEAD_REMOVAL : NOT_A_LEAD_REMOVAL, 403);
            }
            if (!targetHouseholdId) {
                return apiError("This person has no household", 400);
            }

            // Locked demote: refuses to drop the household's last lead, and
            // serializes concurrent demotes so two can't both pass the guard and
            // zero-lead the household (see removeHouseholdLead).
            const result = await prisma.$transaction(async (tx) => {
                const result = await removeHouseholdLead(tx, targetHouseholdId, personId);
                if (result.removed) {
                    await recordAudit(tx, personActor(userId), {
                        action: "DELETE",
                        tableName: "Person",
                        affectedEntityId: personId,
                        secondaryAffectedEntity: targetHouseholdId,
                        oldData: { householdId: targetHouseholdId, personId, isHouseholdLead: true },
                    });
                }
                return result;
            });
            if (!result.removed) {
                if (result.reason === "last_lead") {
                    return apiError("Cannot remove the last lead of a household.", 400);
                }
                if (result.reason === "last_lead_with_email") return apiError(LEAD_WITH_EMAIL_REQUIRED, 409);
                return apiError("This household member is not a lead", 400);
            }

            return NextResponse.json({ message: "Lead removed successfully." }, { status: 200 });

        } catch (error: unknown) {
            if (error instanceof ArchivedHouseholdError) return apiError(error.message, error.status);
            await logBackendError(error, "DELETE /api/household/lead");
            return apiError("Internal Server Error", 500);
        }
    }
);
