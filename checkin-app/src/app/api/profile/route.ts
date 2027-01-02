import { NextResponse } from "next/server";
import { orgToday } from "@/lib/appSettings";
import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { handler, notFound, unauthorized } from "@/security/handler";
import { isValidPhone, formatPhone, PHONE_ERROR } from "@/lib/phone";
import { isYouthPerson } from "@/lib/programAge";
import { AGE_LEAD_ONLY_REFUSAL, AGE_REQUIRED_REFUSAL, InvalidDobError, normalizeAdultDob, YOUTH_READ_ONLY_REFUSAL } from "@/lib/person/adultDob";
import { ageEditRefusal } from "@/lib/person/rules/ageEdit";
import { setsHouseholdAges } from "@/lib/household/leads";
import { nameWrite, nicknameWrite, isNicknameWrite } from "@/lib/person/name";
import { NOTIFICATION_SETTINGS_REFUSAL, parseNotificationSettings } from "@/lib/person/notificationSettings";
import { apiError } from "@/lib/api-response";
import { notifyBoardOfYouthLeads } from "@/lib/membership/boardAlerts";
import { deliverOutbox } from "@/lib/emailOutbox";
import { personActor, recordAudit } from "@/lib/auditActor";
import { reconcileHouseholdConflicts } from "@/lib/emergencyContacts/service";
import { lockHouseholdRows } from "@/lib/household/archiveGuard";

class AgeLeadRequiredError extends Error {}
class AgeRequiredError extends Error {}
class YouthReadOnlyError extends Error {}

export const GET = handler('GET /api/profile', async ({ auth }) => {
    if (auth.type !== 'session') throw unauthorized();
    const profile = await prisma.person.findUnique({
        where: { id: auth.user.id },
        include: {
            visits: {
                where: { deletedAt: null },
                orderBy: { arrivedAt: 'desc' },
                take: 50,
                include: { event: true },
            },
        },
    });
    if (!profile) throw notFound('Profile not found');
    return { Person: profile };
});

export const PATCH = withAuth(
    {},
    async (req, auth) => {
        try {
            const userId = auth.user.id;

            const body = await req.json().catch(() => null);
            if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);

            const me = await prisma.person.findUnique({
                where: { id: userId },
                select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, householdId: true },
            });
            const today = await orgToday();
            // A youth may choose their own optional emails and change nothing else.
            const fields = Object.keys(body);
            const onlyNotificationSettings = fields.length === 1 && fields[0] === "notificationSettings";
            if (me && isYouthPerson(me, today) && !onlyNotificationSettings) {
                return apiError(YOUTH_READ_ONLY_REFUSAL, 403);
            }

            const { name, nickname, phone, dob, over25, notificationSettings } = body;

            if (phone !== undefined && phone !== "" && !isValidPhone(phone)) {
                return apiError(PHONE_ERROR, 400);
            }

            // A submitted-but-blank name is rejected, not silently dropped (Decision 5).
            if (name !== undefined && !nameWrite(name)) {
                return apiError("Name cannot be blank", 400);
            }

            if (!isNicknameWrite(nickname)) {
                return apiError("Invalid nickname", 400);
            }

            const settings = notificationSettings === undefined ? undefined : parseNotificationSettings(notificationSettings);
            if (settings === null) {
                return apiError(NOTIFICATION_SETTINGS_REFUSAL, 400);
            }

            // The profile form always submits both age fields, so either one
            // stands for both; notification-only PATCHes leave them unchanged.
            const age = dob !== undefined || over25 !== undefined ? normalizeAdultDob(dob || null, today, !!over25) : {};
            const ageRefusal = ageEditRefusal(age, me, !me?.householdId);
            if (ageRefusal === "age_required") return apiError(AGE_REQUIRED_REFUSAL, 400);
            if (ageRefusal === "lead_only" && me?.householdId && !(await setsHouseholdAges(prisma, userId, me.householdId))) {
                return apiError(AGE_LEAD_ONLY_REFUSAL, 403);
            }

            const emails: number[] = [];
            let householdId = me?.householdId;
            // Null, with nothing written, when the caller has moved out of the household it locked.
            const save = () => prisma.$transaction(async (tx) => {
                let storedDob: Date | null = null;
                if (householdId !== undefined) {
                    await lockHouseholdRows(tx, [householdId]);
                    // Another save may have changed the caller's age, household or lead status before this one got the lock.
                    const current = await tx.person.findUnique({
                        where: { id: userId },
                        select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, householdId: true },
                    });
                    if (current && current.householdId !== householdId) {
                        householdId = current.householdId;
                        return null;
                    }
                    storedDob = current?.dateOfBirth ?? null;
                    if (current && isYouthPerson(current, today) && !onlyNotificationSettings) throw new YouthReadOnlyError();
                    const storedAgeRefusal = ageEditRefusal(age, current, !current?.householdId);
                    if (storedAgeRefusal === "age_required") throw new AgeRequiredError();
                    if (storedAgeRefusal === "lead_only" && current?.householdId && !(await setsHouseholdAges(tx, userId, current.householdId))) {
                        throw new AgeLeadRequiredError();
                    }
                }
                const updatedProfile = await tx.person.update({
                    where: { id: userId },
                    data: {
                        name: nameWrite(name),
                        nickname: nicknameWrite(nickname),
                        phone: phone !== undefined ? (phone === "" ? null : formatPhone(phone)) : undefined,
                        ...age,
                        notificationSettings: settings,
                    },
                    select: {
                        name: true,
                        nickname: true,
                        email: true,
                        phone: true,
                        dateOfBirth: true,
                        notificationSettings: true,
                    }
                });
                await recordAudit(tx, personActor(userId), {
                    action: "EDIT",
                    tableName: "Person",
                    affectedEntityId: userId,
                    newData: updatedProfile,
                });
                // The new name or phone may match an emergency contact, or stop matching one.
                if (householdId !== undefined) await reconcileHouseholdConflicts(tx, householdId);
                if (dob !== undefined) emails.push(...await notifyBoardOfYouthLeads(tx, [{ id: userId, dateOfBirth: storedDob }]));
                return updatedProfile;
            });
            // Households are locked in id order, so the new one is locked by a fresh transaction, not on top of the old one.
            let updatedProfile = await save();
            while (updatedProfile === null) updatedProfile = await save();
            await deliverOutbox(emails);

            return NextResponse.json({ profile: updatedProfile }, { status: 200 });

        } catch (error) {
            if (error instanceof InvalidDobError) return apiError(error.message, 400);
            if (error instanceof AgeLeadRequiredError) return apiError(AGE_LEAD_ONLY_REFUSAL, 403);
            if (error instanceof AgeRequiredError) return apiError(AGE_REQUIRED_REFUSAL, 400);
            if (error instanceof YouthReadOnlyError) return apiError(YOUTH_READ_ONLY_REFUSAL, 403);
            logger.error("Profile PATCH Error:", error);
            await logBackendError(error, "PATCH /api/profile");
            return apiError("Internal Server Error", 500);
        }
    }
);
