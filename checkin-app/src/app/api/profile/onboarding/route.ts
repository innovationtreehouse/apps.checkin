import { NextResponse } from 'next/server';
import { orgToday } from "@/lib/appSettings";
import { logger, logBackendError } from "@/lib/logger";
import prisma from '@/lib/prisma';
import { withAuth } from "@/lib/auth";
import { upsertPrimaryContact, reconcileHouseholdConflicts, EmergencyContactError } from "@/lib/emergencyContacts/service";
import { isValidPhone, formatPhone, PHONE_ERROR } from "@/lib/phone";
import { apiError } from "@/lib/api-response";
import { isYouthPerson } from "@/lib/programAge";
import { ArchivedHouseholdError, lockHouseholdRows } from "@/lib/household/archiveGuard";

// The inputs an emergency-contact refusal concerns: a bad phone flags the phone; a missing name or phone flags both.
function contactFields(error: EmergencyContactError, phone: unknown) {
    if (error.code !== "incomplete") return undefined;
    const badPhone = typeof phone === "string" && phone.trim() !== "" && !isValidPhone(phone);
    return badPhone ? ["emergencyContactPhone"] : ["emergencyContactName", "emergencyContactPhone"];
}

export const POST = withAuth(
    {},
    async (req, auth) => {
        const userId = auth.user.id;
        let contactPhone: unknown;

        try {
            const body = await req.json().catch(() => null);
            if (!body || typeof body !== "object") return apiError("Invalid JSON", 400);
            const { phone, emergencyContactName, emergencyContactPhone, emergencyContactEmail } = body;
            contactPhone = emergencyContactPhone;

            const user = await prisma.person.findUnique({
                where: { id: userId },
                select: { householdId: true, isHouseholdLead: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true }
            });

            if (!user) {
                return apiError("User not found", 404);
            }
            if (phone !== undefined) {
                if (isYouthPerson(user, await orgToday())) {
                    return apiError("Youth profiles are read-only.", 403);
                }
                if (phone !== "" && !isValidPhone(phone)) {
                    return NextResponse.json({ error: PHONE_ERROR, fields: ["phone"] }, { status: 400 });
                }
                await prisma.$transaction(async (tx) => {
                    await lockHouseholdRows(tx, [user.householdId]);
                    await tx.person.update({
                        where: { id: userId },
                        data: { phone: phone === "" ? null : formatPhone(phone) }
                    });
                    // The new phone may match an emergency contact, or stop matching one.
                    await reconcileHouseholdConflicts(tx, user.householdId);
                });
            }

            const isLead = user.isHouseholdLead;
            if (isLead && user.householdId && (emergencyContactName !== undefined || emergencyContactPhone !== undefined || emergencyContactEmail !== undefined)) {
                // Emergency contact is a separate entity; onboarding edits the
                // household's primary contact. Rejects a member as the contact.
                await upsertPrimaryContact(prisma, user.householdId, {
                    name: emergencyContactName,
                    phone: emergencyContactPhone,
                    email: emergencyContactEmail,
                });
            }

            return NextResponse.json({ success: true });
        } catch (error) {
            if (error instanceof ArchivedHouseholdError) return apiError(error.message, error.status);
            if (error instanceof EmergencyContactError) {
                return NextResponse.json({ error: error.message, fields: contactFields(error, contactPhone) }, { status: 400 });
            }
            logger.error("Error saving onboarding details:", error);
            await logBackendError(error, "POST /api/profile/onboarding");
            return apiError("Failed to save data", 500);
        }
    }
);
