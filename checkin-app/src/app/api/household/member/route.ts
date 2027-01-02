import { NextResponse } from "next/server";
import { orgToday } from "@/lib/appSettings";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { addHouseholdLead, removeHouseholdLead, HouseholdLeadAgeUnknownError, HouseholdLeadLimitError, HouseholdLeadDeniedError, HouseholdLeadYouthError, HouseholdLeadEmailError } from "@/lib/household/leads";
import { reconcileAndWarn } from "@/lib/emergencyContacts/service";
import { isValidPhone, formatPhone, PHONE_ERROR } from "@/lib/phone";
import { HOUSEHOLD_PEER_SELECT } from "@/lib/household/participantProjection";
import { householdLeadship, householdLeadsWhere, setsHouseholdAges } from "@/lib/household/leads";
import { AGE_LEAD_ONLY_REFUSAL, AGE_REQUIRED_REFUSAL, InvalidDobError, normalizeAdultDob, YOUTH_READ_ONLY_REFUSAL } from "@/lib/person/adultDob";
import { ageEditRefusal } from "@/lib/person/rules/ageEdit";
import { memberEmailEdit, recordEditRefusal } from "@/lib/person/rules/memberEdit";
import { nameWrite, nicknameWrite, isNicknameWrite } from "@/lib/person/name";
import { apiError } from "@/lib/api-response";
import { getEmailSenderIdentity } from "@/lib/emailIdentity";
import { lockedEmailHelp } from "@/lib/person/signInEmail";
import { EMAIL_LOCK_RELATIONS, EMAIL_LOCK_SELECT, isEmailLocked } from "@/lib/person/emailLock";
import { isDesignatedEmail, designatedEmailRefusalForBoard } from "@/lib/membership/volunteerDesignation";
import { EMAIL_IN_USE_REFUSAL, isEmailInUseError } from "@/lib/household/emailInUse";
import { lockAndFindDeniedHousehold, raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import { personActor } from "@/lib/auditActor";
import { notifyBoardOfYouthLeads } from "@/lib/membership/boardAlerts";
import { deliverOutbox } from "@/lib/emailOutbox";
import { changeSignInEmail } from "@/lib/emailChange";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { TreehouseSignInError } from "@/lib/household/treehouseAccount";
import { settleAfterEvent } from "@/lib/membership/settleHouseholdBg";

class EmailBecameLockedError extends Error {}
class LeftHouseholdError extends Error {}
class LeadRequiredError extends Error {}
class AgeRequiredError extends Error {}
class YouthReadOnlyError extends Error {}
class DeclarationRefusedError extends Error {}

const MEMBER_NOT_FOUND = "That household member was not found";
const EDIT_LEAD_ONLY_REFUSAL = "Only household leads can edit household members";

export const PATCH = withAuth(
    {},
    async (req, auth) => {
        let requestedEmail: unknown;
        try {
            const userId = auth.user.id;

            const body = await req.json();
            const { personId, name, nickname, email, dob, phone, isLead, over25, allergies } = body;
            requestedEmail = email;

            if (!personId) {
                return apiError("Participant ID is required", 400);
            }

            // Phone is optional for a member, but if supplied it must be valid.
            if (phone !== undefined && phone !== "" && !isValidPhone(phone)) {
                return apiError(PHONE_ERROR, 400);
            }

            // A submitted-but-blank name is rejected, not silently dropped.
            if (name !== undefined && !nameWrite(name)) {
                return apiError("Name cannot be blank", 400);
            }

            if (!isNicknameWrite(nickname)) {
                return apiError("Invalid nickname", 400);
            }

            const hh = await householdLeadship(userId);

            if (!hh) {
                return apiError("You must create a household first", 400);
            }
            const householdId = hh.householdId;

            // Leads edit anyone in the household; anyone may edit their own record.
            if (!hh.isLead && personId !== userId) {
                return apiError(EDIT_LEAD_ONLY_REFUSAL, 403);
            }

            const targetHouseholdMember = await prisma.person.findUnique({
                where: { id: personId },
                include: EMAIL_LOCK_RELATIONS,
            });
            if (!targetHouseholdMember || targetHouseholdMember.householdId !== householdId) {
                return apiError(MEMBER_NOT_FOUND, 404);
            }

            const today = await orgToday();
            const edit = { ownRecord: personId === userId, dob, over25 };
            const recordRefusal = recordEditRefusal(edit, targetHouseholdMember, today);
            if (recordRefusal?.reason === "youth_read_only") return apiError(YOUTH_READ_ONLY_REFUSAL, 403);
            if (recordRefusal) return apiError(recordRefusal.message, 400);

            const age = normalizeAdultDob(dob, today, over25, targetHouseholdMember.dateOfBirth);
            const ageRefusal = ageEditRefusal(age, targetHouseholdMember, false);
            if (ageRefusal === "age_required") return apiError(AGE_REQUIRED_REFUSAL, 400);
            if (ageRefusal === "lead_only" && !(await setsHouseholdAges(prisma, userId, householdId))) {
                return apiError(AGE_LEAD_ONLY_REFUSAL, 403);
            }

            const emailEdit = memberEmailEdit(email, targetHouseholdMember);
            if (emailEdit === "bad_email") return apiError("Invalid email format", 400);
            if (emailEdit === "sign_in_linked" || emailEdit === "grant_held") {
                const { replyTo } = await getEmailSenderIdentity();
                return apiError(lockedEmailHelp(replyTo?.[0]), 400);
            }

            const { holdsGrant, emailChanged } = emailEdit;
            // The form resends an unchanged email on every save; only a change is refused.
            if (emailChanged && await isDesignatedEmail(prisma, email)) {
                return apiError(await designatedEmailRefusalForBoard(), 400);
            }

            const { updatedHouseholdMember, leadRejection, deniedLead, warning, promoted, emails } = await prisma.$transaction(async (tx) => {
                // Lead changes lock OrgMembership before Household (lib/lockOrder.ts). The result is
                // unused: addHouseholdLead refuses a denied household, and the field edits still save.
                if (isLead !== undefined) await lockAndFindDeniedHousehold(tx, [householdId]);
                await lockLiveHouseholds(tx, [householdId]);
                // Household moves and age edits here hold the same lock, so this sees one that committed while the edit waited.
                const storedAge = await tx.person.findFirst({ where: { id: personId, householdId }, select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true } });
                if (!storedAge) throw new LeftHouseholdError();
                // Removing a lead takes this lock too, so the caller's lead status holds until the edit commits.
                if (personId !== userId && !await tx.person.findFirst({ where: { id: userId, ...householdLeadsWhere(householdId) }, select: { id: true } })) {
                    throw new LeadRequiredError(EDIT_LEAD_ONLY_REFUSAL);
                }
                const storedRecordRefusal = recordEditRefusal(edit, storedAge, today);
                if (storedRecordRefusal?.reason === "youth_read_only") throw new YouthReadOnlyError();
                if (storedRecordRefusal) throw new DeclarationRefusedError(storedRecordRefusal.message);
                const ageToWrite = normalizeAdultDob(dob, today, over25, storedAge.dateOfBirth);
                const storedAgeRefusal = ageEditRefusal(ageToWrite, storedAge, false);
                if (storedAgeRefusal === "age_required") throw new AgeRequiredError();
                if (storedAgeRefusal === "lead_only" && !(await setsHouseholdAges(tx, userId, householdId))) {
                    throw new LeadRequiredError(AGE_LEAD_ONLY_REFUSAL);
                }
                // A grant holder may resend an equivalent address, which is never written over the stored one.
                const updatedHouseholdMember = await changeSignInEmail(tx, { id: personId, householdId, email: targetHouseholdMember.email }, holdsGrant ? undefined : email, {
                    by: { actor: personActor(userId), cause: "household_card_edit" },
                    sameInboxSkipsTreehouseCheck: true,
                }, (emailColumns) => tx.person.update({
                    where: { id: personId },
                    data: {
                        name: nameWrite(name),
                        nickname: nicknameWrite(nickname),
                        ...emailColumns,
                        phone: phone !== undefined ? (phone === "" ? null : formatPhone(phone)) : undefined,
                        ...ageToWrite,
                        allergies: allergies !== undefined ? (allergies === "" ? null : allergies) : undefined,
                    },
                    select: HOUSEHOLD_PEER_SELECT,
                }));

                // Read after the write and roll back: a grant or sign-in this misses commits
                // after the edit, so it lands on the new address rather than being changed under.
                if (email !== undefined && !holdsGrant) {
                    const stored = await tx.person.findUnique({ where: { id: personId }, select: EMAIL_LOCK_SELECT });
                    if (stored && isEmailLocked(stored)) throw new EmailBecameLockedError();
                }

                // Set when the field edits saved but the requested promotion to lead
                // was refused (lead cap, youth, no age, or denied household). Reported back
                // rather than failing the whole edit, so the form can say the household
                // member's details were saved even though they weren't made a lead.
                let leadRejection: string | null = null;
                let deniedLead: HouseholdLeadDeniedError | null = null;
                let promoted = false;

                if (isLead !== undefined && personId !== userId) {
                    const currentTarget = await tx.person.findUnique({
                        where: { id: personId },
                        select: { isHouseholdLead: true }
                    });
                    const currentLead = !!currentTarget?.isHouseholdLead;

                    if (isLead && !currentLead) {
                        try {
                            promoted = (await addHouseholdLead(tx, householdId, personId)).created;
                            await tx.auditLog.create({
                                data: {
                                    actorId: userId,
                                    action: "CREATE",
                                    tableName: "Person",
                                    affectedEntityId: personId,
                                    secondaryAffectedEntity: householdId
                                }
                            });
                        } catch (e) {
                            if (e instanceof HouseholdLeadLimitError || e instanceof HouseholdLeadYouthError || e instanceof HouseholdLeadAgeUnknownError) {
                                leadRejection = e.message;
                            } else if (e instanceof HouseholdLeadDeniedError) {
                                leadRejection = e.message;
                                deniedLead = e;
                            } else {
                                throw e;
                            }
                        }
                    } else if (!isLead && currentLead) {
                        // Locked demote (shared with the lead route). Silently a
                        // no-op for the household's last lead, or its only lead with
                        // an email: the member edit still saves; leadership stays.
                        const result = await removeHouseholdLead(tx, householdId, personId);
                        if (result.removed) {
                            await tx.auditLog.create({
                                data: {
                                    actorId: userId,
                                    action: "DELETE",
                                    tableName: "Person",
                                    affectedEntityId: personId,
                                    secondaryAffectedEntity: householdId
                                }
                            });
                        }
                    }
                }

                await tx.auditLog.create({
                    data: {
                        actorId: userId,
                        action: "EDIT",
                        tableName: "Person",
                        affectedEntityId: targetHouseholdMember.id,
                        newData: updatedHouseholdMember
                    }
                });

                // Edits to a member's name/phone/email can make them match an
                // emergency contact (direction B): re-evaluate and warn if so.
                const warning = await reconcileAndWarn(tx, householdId);

                const emails = dob !== undefined ? await notifyBoardOfYouthLeads(tx, [{ id: personId, dateOfBirth: storedAge.dateOfBirth }]) : [];
                return { updatedHouseholdMember, leadRejection, deniedLead, warning, promoted, emails };
            });
            await deliverOutbox(emails);
            // A lead who already holds a current check can qualify the household's waiting application.
            if (promoted) await settleAfterEvent(householdId, "lead promotion", {}, { personId });
            if (deniedLead) {
                const ref = { householdId: deniedLead.householdId, personId: deniedLead.personId };
                try {
                    await raiseDeniedHouseholdActivity({ ...ref, what: "household lead promotion refused" });
                } catch (error) {
                    // The edit has committed, so this failure must not read as a failed save.
                    logger.error("Household Member PATCH denied household raise failed:", ref, error);
                    await logBackendError(error, "PATCH /api/household/member denied household raise", ref);
                }
            }

            return NextResponse.json({
                householdMember: updatedHouseholdMember,
                message: leadRejection ? "Household member updated, but not added as a lead." : "Household member updated successfully.",
                leadRejection,
                warning,
            }, { status: 200 });

        } catch (error: unknown) {
            if (error instanceof ArchivedHouseholdError || error instanceof TreehouseSignInError || error instanceof HouseholdLeadEmailError) return apiError(error.message, error.status);
            if (error instanceof HouseholdLeadLimitError || error instanceof InvalidDobError) {
                return apiError(error.message, 400);
            }
            if (error instanceof LeftHouseholdError) return apiError(MEMBER_NOT_FOUND, 404);
            if (error instanceof LeadRequiredError) return apiError(error.message, 403);
            if (error instanceof AgeRequiredError) return apiError(AGE_REQUIRED_REFUSAL, 400);
            if (error instanceof YouthReadOnlyError) return apiError(YOUTH_READ_ONLY_REFUSAL, 403);
            if (error instanceof DeclarationRefusedError) return apiError(error.message, 400);
            if (error instanceof EmailBecameLockedError) {
                const { replyTo } = await getEmailSenderIdentity();
                return apiError(lockedEmailHelp(replyTo?.[0]), 400);
            }
            if (isEmailInUseError(error, requestedEmail)) {
                return apiError(EMAIL_IN_USE_REFUSAL, 400);
            }
            await logBackendError(error, "PATCH /api/household/member");
            return apiError("Internal Server Error", 500);
        }
    }
);
