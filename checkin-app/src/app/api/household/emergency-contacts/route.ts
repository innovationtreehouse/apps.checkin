import { NextResponse } from "next/server";
import { logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { createContact, listContacts, present, EmergencyContactError } from "@/lib/emergencyContacts/service";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { leadHousehold } from "@/lib/household/leads";
import { apiError } from "@/lib/api-response";
import { ArchivedHouseholdError } from "@/lib/household/archiveGuard";
import { personActor, recordAudit } from "@/lib/auditActor";
import { invalidateAttendanceCache } from "@/lib/getFullAttendance";
import { handler, ApiResponseError, unauthorized } from "@/security/handler";

export const GET = handler('GET /api/household/emergency-contacts', async ({ auth }) => {
    if (auth.type !== "session") throw unauthorized();
    try {
        const hh = await leadHousehold(auth.user.id);
        if (typeof hh !== "number") throw new ApiResponseError(hh.status, hh.error);
        const contacts = await listContacts(prisma, hh);
        return { LeadEmergencyContact: contacts.map((c) => ({ ...present(c), householdId: hh })) };
    } catch (error) {
        if (error instanceof ApiResponseError) throw error;
        await logBackendError(error, "GET /api/household/emergency-contacts");
        throw new ApiResponseError(500, "Internal Server Error");
    }
});

export const POST = withAuth({}, async (req, auth) => {
    const hh = await leadHousehold(auth.user.id);
    if (typeof hh !== "number") return apiError(hh.error, hh.status);

    try {
        const { name, phone, email, relationship, priority } = await req.json();
        if (email && !isValidEmail(email)) {
            return apiError("Invalid email format", 400);
        }
        const contact = await prisma.$transaction(async (tx) => {
            const contact = await createContact(tx, hh, { name, phone, email, relationship, priority });
            await recordAudit(tx, personActor(auth.user.id), {
                action: "CREATE",
                tableName: "EmergencyContact",
                affectedEntityId: contact.id,
                secondaryAffectedEntity: hh,
                newData: { name: contact.name, phone: contact.phone },
            });
            return contact;
        });
        invalidateAttendanceCache();
        return NextResponse.json({ contact: present(contact) }, { status: 201 });
    } catch (error) {
        if (error instanceof EmergencyContactError) return apiError(error.message, 400);
        if (error instanceof ArchivedHouseholdError) return apiError(error.message, error.status);
        await logBackendError(error, "POST /api/household/emergency-contacts");
        return apiError("Internal Server Error", 500);
    }
});
