import { NextRequest, NextResponse } from "next/server";
import { orgToday } from "@/lib/appSettings";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import type { AgeToCome, Person } from "@/generated/prisma/client";
import { withAuth } from "@/lib/auth";
import { isValidPhone, formatPhone, PHONE_ERROR } from "@/lib/phone";
import { nameWrite, nicknameWrite, isNicknameWrite } from "@/lib/person/name";
import { apiError } from "@/lib/api-response";
import { acceptedAgeToCome, AGE_GROUP_BOARD_ONLY_REFUSAL, AGE_GROUP_CHOICE_REFUSAL, AGE_REQUIRED_REFUSAL, ageGroupRefusal, changesAge, leavesAgeUnknown } from "@/lib/person/adultDob";
import { OWN_HOUSEHOLD_EMAIL_CHANGE_REFUSAL, refuseSelfGrant } from "@/lib/membership/selfGrantGuard";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";
import { EMAIL_CHANGE_IN_USE_REFUSAL, isBadEmailChange, isEmailInUseError } from "@/lib/household/emailInUse";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { readdressUnsentEmails } from "@/lib/emailOutbox";
import { personActor } from "@/lib/auditActor";
import { isYouthPerson } from "@/lib/programAge";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { HouseholdLeadEmailError, refuseLeavingNoLeadWithEmail } from "@/lib/household/leads";
import { TreehouseSignInError, refusesTreehouseSignIn } from "@/lib/household/treehouseAccount";
import { reconcileHouseholdConflicts } from "@/lib/emergencyContacts/service";
import { leaderEmailClearRefusal } from "@/lib/programs/leaderEligibility";

/** The age group can't be recorded for this person, found under the household's lock. */
class AgeGroupRefusedError extends Error {
    readonly status = 409;
}

export const PUT = withAuth<{ params: Promise<{ id: string }> }>(
    { roles: ['isSysadmin', 'isBoardMember'] },
    async (request: NextRequest, auth, { params }) => {
    let requestedEmail: unknown;
    try {
        const resolvedParams = await params;
        const id = parseInt(resolvedParams.id, 10);
        if (isNaN(id)) {
            return apiError("Invalid participant ID", 400);
        }

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);
        requestedEmail = body.email;

        const updateData: Partial<Pick<Person, "name" | "nickname" | "email" | "phone" | "isDeclaredAdult" | "ageToCome" | "householdJoinPending">>
            & { emailVerified?: null; googleId?: null; emailUndeliverableAt?: null } = {};
        if (body.name !== undefined) {
            const writtenName = nameWrite(body.name);
            if (!writtenName) {
                return apiError("Name cannot be blank", 400);
            }
            updateData.name = writtenName;
        }
        // The name this person goes by, printed on their badge in place of the first
        // name parsed out of `name`. Optional, so a blank clears it rather than being
        // rejected; `undefined` leaves the stored value alone.
        if (!isNicknameWrite(body.nickname)) {
            return apiError("Invalid nickname", 400);
        }
        const nickname = nicknameWrite(body.nickname);
        if (nickname !== undefined) updateData.nickname = nickname;
        if (body.email !== undefined) updateData.email = typeof body.email === "string" ? normalizeEmail(body.email) : body.email;
        if (body.phone !== undefined) {
            if (body.phone !== "" && body.phone !== null && !isValidPhone(body.phone)) {
                return apiError(PHONE_ERROR, 400);
            }
            updateData.phone = body.phone === "" || body.phone === null ? null : formatPhone(body.phone);
        }
        if (body.isDeclaredAdult !== undefined) updateData.isDeclaredAdult = Boolean(body.isDeclaredAdult);
        let ageToCome: AgeToCome | null = null;
        if (body.ageToCome !== undefined) {
            if (!auth.user.isBoardMember) return apiError(AGE_GROUP_BOARD_ONLY_REFUSAL, 403);
            ageToCome = acceptedAgeToCome(body.ageToCome, ["ADULT", "CHILD"]);
            if (!ageToCome) return apiError(AGE_GROUP_CHOICE_REFUSAL, 400);
            // An over-25 declaration in the same save is the age itself, so no group is recorded.
            if (updateData.isDeclaredAdult === true) ageToCome = null;
            else updateData.ageToCome = ageToCome;
        }

        if (Object.keys(updateData).length === 0) {
            return apiError("No fields to update provided", 400);
        }

        // dateOfBirth and householdId are read for the guards below but deliberately
        // kept out of the audit payload — this route neither ships nor writes them.
        const existing = await prisma.person.findUnique({
            where: { id },
            select: { name: true, nickname: true, email: true, phone: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, householdId: true },
        });
        if (!existing) {
            return apiError("Participant not found", 404);
        }
        const { dateOfBirth: priorDob, householdId, ageToCome: _ageToCome, ...prior } = existing;

        const declaration = body.isDeclaredAdult === undefined ? {} : { isDeclaredAdult: Boolean(body.isDeclaredAdult) };
        if (changesAge(declaration, existing) && leavesAgeUnknown(declaration, existing)) {
            return apiError(AGE_REQUIRED_REFUSAL, 400);
        }

        if (isBadEmailChange(body.email, prior.email)) {
            return apiError("Invalid email format", 400);
        }
        const leaderKeepsEmail = await leaderEmailClearRefusal(prisma, id, body.email, prior.email);
        if (leaderKeepsEmail) return apiError(leaderKeepsEmail, 409);

        // A date of birth on file supersedes the over-25 declaration (normalizeAdultDob):
        // a person has one or the other, never both. Coerced rather than refused so a row
        // that holds both is repaired on its next edit instead of being unsaveable, since
        // the edit form resubmits the whole record.
        if (updateData.isDeclaredAdult === true && priorDob) {
            updateData.isDeclaredAdult = false;
        }
        // An over-25 declaration is the age that was owed.
        if (updateData.isDeclaredAdult === true) updateData.ageToCome = null;
        const afterSave = {
            ...existing,
            ...(typeof updateData.isDeclaredAdult === "boolean" && { isDeclaredAdult: updateData.isDeclaredAdult }),
            ...(ageToCome && { ageToCome }),
        };

        // A linked Google account signs in as whoever holds it, so a changed address
        // ends every existing link; the next sign-in must come from the new address.
        const emailChanged = body.email !== undefined
            && normalizeEmail(body.email ?? "") !== normalizeEmail(prior.email ?? "");
        let emailChangeReason: string | undefined;
        if (emailChanged) {
            // The email decides who signs in as this person, so only a board member
            // outside their household changes it, and says why.
            if (!auth.user.isBoardMember) {
                return apiError("Only a board member can change a person's email.", 403);
            }
            emailChangeReason = typeof body.emailChangeReason === "string" ? body.emailChangeReason.trim() : "";
            if (!emailChangeReason) {
                return apiError("Give a reason for changing this person's email.", 400);
            }
            if (await refuseSelfGrant(prisma, auth.user.id, { personId: id, householdId }, {
                table: "Person",
                attempted: { email: updateData.email ?? null },
            })) {
                return apiError(OWN_HOUSEHOLD_EMAIL_CHANGE_REFUSAL, 403);
            }
            updateData.emailVerified = null;
            updateData.googleId = null;
            // A corrected address is sent to again.
            updateData.emailUndeliverableAt = null;
        }

        // A new address gets its own first sign-in, and a youth stays where they were added:
        // a Board edit closes a household question that the record's youth cannot answer.
        if (emailChanged || (auth.user.isBoardMember && isYouthPerson(afterSave, await orgToday()))) {
            updateData.householdJoinPending = false;
        }

        const updatedParticipant = await prisma.$transaction(async (tx) => {
            await lockLiveHouseholds(tx, [householdId]);
            let priorAgeToCome: AgeToCome | null = null;
            if (ageToCome) {
                // Read under the Household lock, the one a lead promotion takes.
                const onFile = await tx.person.findUniqueOrThrow({
                    where: { id },
                    select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, isHouseholdLead: true },
                });
                const refusal = ageGroupRefusal(ageToCome, onFile);
                if (refusal) throw new AgeGroupRefusedError(refusal);
                priorAgeToCome = onFile.ageToCome;
            }
            if (emailChanged) await refuseLeavingNoLeadWithEmail(tx, householdId, id, { email: updateData.email });
            if (emailChanged && await refusesTreehouseSignIn(tx, { id, householdId }, updateData.email)) throw new TreehouseSignInError();
            if (emailChanged && body.email) await removeAliasesForSignInEmail(tx, body.email, personActor(auth.user.id), "board_email_change");
            const unlinked = emailChanged ? (await tx.account.deleteMany({ where: { userId: id } })).count : 0;
            const updated = await tx.person.update({
                where: { id },
                data: updateData,
                include: {
                    household: true
                }
            });
            if (emailChanged) await readdressUnsentEmails(tx, prior.email, updated.email);
            // The new name, phone or email may match an emergency contact, or stop matching one.
            await reconcileHouseholdConflicts(tx, updated.householdId);
            // The audit row names the age group a Board member picked and the one it replaces, null
            // for none. It shows the household question closing only on an email change: a Board save
            // of a youth that keeps the email closes it with nothing about that in the row.
            const { ageToCome: _group, householdJoinPending, ...audited } = updateData;
            await tx.auditLog.create({
                data: {
                    actorId: auth.user.id,
                    action: "EDIT",
                    tableName: "Person",
                    affectedEntityId: id,
                    oldData: { ...prior, ...(ageToCome && { ageToCome: priorAgeToCome }) },
                    newData: {
                        ...audited,
                        ...(emailChanged && { householdJoinPending }),
                        ...(ageToCome && { ageToCome }),
                        ...(emailChangeReason && { emailChangeReason }),
                    },
                },
            });
            if (unlinked > 0) {
                await tx.auditLog.create({
                    data: {
                        actorId: auth.user.id,
                        action: "DELETE",
                        tableName: "Account",
                        affectedEntityId: id,
                        oldData: { linkedAccounts: unlinked },
                        newData: { reason: "email changed" },
                    },
                });
            }
            return updated;
        });

        const formatted = {
            id: updatedParticipant.id,
            name: updatedParticipant.name,
            nickname: updatedParticipant.nickname,
            email: updatedParticipant.email,
            phone: updatedParticipant.phone,
            dateOfBirth: updatedParticipant.dateOfBirth,
            isDeclaredAdult: updatedParticipant.isDeclaredAdult,
            lastBackgroundCheck: updatedParticipant.lastBackgroundCheck,
            isBoardMember: updatedParticipant.isBoardMember,
            isKeyholder: updatedParticipant.isKeyholder,
            household: updatedParticipant.household,
        };

        return NextResponse.json({ participant: formatted });
    } catch (error) {
        if (error instanceof AgeGroupRefusedError || error instanceof ArchivedHouseholdError || error instanceof TreehouseSignInError || error instanceof HouseholdLeadEmailError) return apiError(error.message, error.status);
        if (isEmailInUseError(error, requestedEmail)) {
            return apiError(EMAIL_CHANGE_IN_USE_REFUSAL, 400);
        }
        logger.error("Failed to update participant:", error);
        await logBackendError(error, "PUT /api/membership-ops/people/[id]");
        return apiError("Failed to update participant", 500);
    }
});
