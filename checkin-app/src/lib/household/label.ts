/** A household's name, or "Household #id" when it has none. */
export function householdLabel(household: { id: number; name?: string | null }): string {
  return household.name || `Household #${household.id}`;
}
