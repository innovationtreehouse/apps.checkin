import { isValidContact } from "@/lib/emergencyContacts/valid";
import prisma from "@/lib/prisma";
import { logBackendError } from "@/lib/logger";
import { handler, ApiResponseError } from "@/security/handler";
import { buildingLink } from "@/lib/kioskSeen";

// Front-desk contact sheet: every household with at least one member to look up.
export const GET = handler(
    'GET /api/safety/emergency-contacts',
    async () => {
        try {
            const households = await prisma.household.findMany({
                where: { householdMembers: { some: {} } },
                select: {
                    id: true,
                    name: true,
                    householdMembers: {
                        select: {
                            id: true,
                            name: true,
                            email: true,
                            phone: true,
                            isHouseholdLead: true,
                            visits: {
                                where: { departedAt: null, deletedAt: null },
                                select: { id: true }
                            }
                        }
                    },
                    emergencyContacts: {
                        select: { id: true, name: true, phone: true, email: true, relationship: true, conflictParticipantId: true },
                        orderBy: [{ priority: "asc" }, { id: "asc" }]
                    }
                }
            });

            const formattedHouseholds = households.map(h => {
                const isPresent = h.householdMembers.some(p => p.visits.length > 0);
                const contacts = h.emergencyContacts.map(c => ({
                    id: c.id,
                    name: c.name,
                    phone: c.phone,
                    email: c.email,
                    relationship: c.relationship,
                    // Invalid: flagged as a household member, or missing a name or phone (kept for audit).
                    invalid: !isValidContact(c),
                }));
                const primaryValid = contacts.find(c => !c.invalid) ?? null;

                return {
                    id: h.id,
                    name: h.name,
                    // Back-compat fields: the primary valid contact.
                    emergencyContactName: primaryValid?.name ?? null,
                    emergencyContactPhone: primaryValid?.phone ?? null,
                    emergencyContacts: contacts,
                    isPresent,
                    householdMembers: h.householdMembers.map(p => ({
                        id: p.id,
                        name: p.name,
                        isPresent: p.visits.length > 0
                    })),
                    leads: h.householdMembers.filter(p => p.isHouseholdLead).map(p => ({
                        id: p.id,
                        name: p.name,
                        phone: p.phone,
                        email: p.email
                    }))
                };
            });

            return { SafetyContactSheet: { households: formattedHouseholds, building: buildingLink() } };
        } catch (error) {
            await logBackendError(error, "GET /api/safety/emergency-contacts");
            throw new ApiResponseError(500, "Internal Server Error fetching emergency contacts.");
        }
    }
);
