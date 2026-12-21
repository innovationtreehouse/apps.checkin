/** Household-create data for a lead beside the person under test, when that person must not be one. */
export const WITH_LEAD = {
    householdMembers: { create: { name: "Household Lead", isDeclaredAdult: true, isHouseholdLead: true } },
};
