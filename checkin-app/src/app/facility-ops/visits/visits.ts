import { MAX_VISIT_MS } from '@/lib/visitTimes';

export type VisitSource = 'SCANNER' | 'WEB' | 'TYPED' | 'LEAD_MARKED' | 'FACILITY_CLOSE' | 'AUTO_CLOSE';

export type Visit = {
  id: number;
  arrivedAt: string | null;
  departedAt?: string | null;
  arrivedVia?: VisitSource | null;
  departedVia?: VisitSource | null;
  facilityCloseId?: number | null;
  facilityClose?: { closedBy?: { name?: string | null } | null } | null;
  person?: { name?: string | null; email?: string | null } | null;
  event?: { name?: string | null } | null;
  deletedAt?: string | null;
  deletedById?: number | null;
};

export type RemovedAnswer = { visits: { Visit: Visit[]; Person: { id: number; name: string }[] } };

// What is wrong with a departure given its arrival, or undefined when either is blank or the pair is fine.
export const departureError = (arrivedAt: string, departedAt: string) => {
  if (!arrivedAt || !departedAt) return undefined;
  const span = Date.parse(departedAt) - Date.parse(arrivedAt);
  if (span <= 0) return 'Departure time must be after arrival time';
  if (span > MAX_VISIT_MS) return 'A visit cannot be longer than 24 hours.';
  return undefined;
};

export type AddErrors = { personId?: string; arrivedAt?: string; departedAt?: string };

export type SortKey = 'id' | 'participant' | 'event' | 'arrivedAt' | 'departedAt';

export const sortValue = (v: Visit, key: SortKey): string | number => {
  switch (key) {
    case 'id': return v.id;
    case 'participant': return (v.person?.name || v.person?.email || '').toLowerCase();
    case 'event': return (v.event?.name || 'Open Facility').toLowerCase();
    case 'arrivedAt': return v.arrivedAt ? Date.parse(v.arrivedAt) : 0;
    case 'departedAt': return v.departedAt ? Date.parse(v.departedAt) : 0;
  }
};

export type SortState = { key: SortKey; dir: 'asc' | 'desc' };
