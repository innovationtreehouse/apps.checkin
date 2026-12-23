import { countHouseholdsMissingValidContact } from "@/lib/membership/householdsMissingContact";

export interface EmergencyContactNotifications {
    /**
     * Households that need a valid emergency contact and have none — the
     * "a member was added over the contact and nobody added a replacement" alarm.
     */
    householdsMissingValidContact: number;
}

/**
 * One domain's contribution to GET /api/notifications. Visible to the same roles
 * that can read the emergency-contacts directory (isSysadmin / board / isKeyholder).
 */
export async function getEmergencyContactNotifications(user: {
    isSysadmin?: boolean;
    isBoardMember?: boolean;
    isKeyholder?: boolean;
}): Promise<EmergencyContactNotifications> {
    const canSee = !!(user.isSysadmin || user.isBoardMember || user.isKeyholder);
    return { householdsMissingValidContact: canSee ? await countHouseholdsMissingValidContact() : 0 };
}
