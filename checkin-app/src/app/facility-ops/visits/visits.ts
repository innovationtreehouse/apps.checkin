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
