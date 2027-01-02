import type { VisitFormErrors } from '@/lib/visitTimes';

export type VisitSource = 'SCANNER' | 'WEB' | 'TYPED' | 'LEAD_MARKED' | 'FACILITY_CLOSE' | 'AUTO_CLOSE';

export type Visit = {
  id: number;
  personId: number;
  arrivedAt: string | null;
  departedAt?: string | null;
  arrivedVia?: VisitSource | null;
  departedVia?: VisitSource | null;
  facilityCloseId?: number | null;
  facilityClose?: { closedBy?: { name?: string | null } | null } | null;
  person?: { name?: string | null; email?: string | null; householdId?: number | null } | null;
  event?: { name?: string | null } | null;
  deletedAt?: string | null;
  deletedById?: number | null;
};

/** One page of the log: a bare list, or with removed visits shown, the list and who removed them. */
export type VisitsAnswer = { visits: Visit[] | { Visit: Visit[]; Person: { id: number; name: string }[] } };

const PATH = '/facility-ops/visits';

/** Visit History on one visit, found whether or not it has been removed. */
export const visitHref = (visitId: number) => `${PATH}?visit=${visitId}&removed=1`;

/** Visit History on one person's visits of one "yyyy-mm-dd" day. */
export const personDayHref = (personId: number, day: string) => `${PATH}?person=${personId}&from=${day}&to=${day}`;

export type AddErrors = VisitFormErrors & { personId?: string };

export const SORT_KEYS = ['arrivedAt', 'id', 'participant', 'event', 'departedAt', 'deletedAt'] as const;
export type SortKey = (typeof SORT_KEYS)[number];

export const SORT_DIRS = ['desc', 'asc'] as const;
export type SortState = { key: SortKey; dir: (typeof SORT_DIRS)[number] };
