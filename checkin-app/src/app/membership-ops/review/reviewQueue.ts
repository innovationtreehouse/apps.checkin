export interface Person {
    id: number;
    name: string | null;
    email: string | null;
}
// Shape returned by GET /api/membership/reviews (security-stripped model rows).
// Every item is a check review. One with a person returns them (name + household);
// one a household asked for also returns that household and its leads, the people
// its first reviewer names from. Children are never sent.
export interface QueueItem {
  id: number;
  subjectPerson: { id: number; name: string | null; householdId: number | null; household: { name: string | null } | null } | null;
  requestedForHousehold: { name: string | null; householdMembers: Person[] } | null;
  _count: { attestations: number };
}

// Who this review is about — its person, else the household that asked for it.
export const applicantLabel = (item: QueueItem) =>
  item.subjectPerson
    ? item.subjectPerson.name || `Person #${item.subjectPerson.id}`
    : item.requestedForHousehold?.name || `Household (review #${item.id})`;

// How many reviewers have decided. What they decided is not sent, so the next one judges for themself.
export const decisionsSoFar = (item: QueueItem) => item._count.attestations;

export const personName = (item: QueueItem, personId: number) => {
  if (item.subjectPerson?.id === personId) return item.subjectPerson.name || `Person #${personId}`;
  const p = (item.requestedForHousehold?.householdMembers ?? []).find((m) => m.id === personId);
  return p?.name || p?.email || `Person #${personId}`;
};
