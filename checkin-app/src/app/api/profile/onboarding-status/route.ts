import { orgToday } from "@/lib/appSettings";
import { isValidContact } from "@/lib/emergencyContacts/valid";
import { logger, logBackendError } from "@/lib/logger";
import prisma from '@/lib/prisma';
import { isYouthPerson } from "@/lib/programAge";
import { handler, ApiResponseError, notFound, unauthorized } from "@/security/handler";

export const GET = handler(
    'GET /api/profile/onboarding-status',
    async ({ auth }) => {
        if (auth.type !== 'session') throw unauthorized();
        const userId = auth.user.id;

        try {
            const user = await prisma.person.findUnique({
                where: { id: userId },
                include: {
                    household: {
                        include: { emergencyContacts: { orderBy: [{ priority: "asc" }, { id: "asc" }] } },
                    },
                }
            });

            if (!user) {
                throw notFound("Participant not found");
            }

            // Youth are never required to provide a phone number
            const needsPhone = !user.phone && !isYouthPerson(user, await orgToday());
            const isLead = user.isHouseholdLead;

            // A lead needs a contact when no valid (non-member, complete) one exists.
            const validContact = user.household?.emergencyContacts.find(isValidContact);
            const primaryContact = user.household?.emergencyContacts[0];
            const needsEmergencyContact = isLead && !validContact;

            return { OnboardingStatus: {
                personId: user.id,
                phone: user.phone || "",
                needsPhone,
                isLead: Boolean(isLead),
                needsEmergencyContact: Boolean(needsEmergencyContact),
                emergencyContactName: primaryContact?.name || "",
                emergencyContactPhone: primaryContact?.phone || ""
            } };
        } catch (error) {
            if (error instanceof ApiResponseError) throw error;
            logger.error("Error checking onboarding status:", error);
            await logBackendError(error, "GET /api/profile/onboarding-status");
            throw new ApiResponseError(500, "Failed to check status");
        }
    }
);
