import { CLOSABLE_STATUSES, awaitingBgReview, refundableApplication, type ProcessKind, type ProcessStatus } from "@/lib/membership/lifecycle";

export interface Person {
  id: number;
  name: string | null;
  email: string | null;
  isHouseholdLead: boolean;
}
export interface Attestation {
  id: number;
  result: string;
  subjectPersonId: number | null;
  isMarkedVolunteerFamily: boolean;
}
export interface ProcessRow {
  id: number;
  kind: string;
  status: string;
  createdAt: string;
  zohoEnvelopeId: string | null;
  contractSignedAt: string | null;
  bgConsentAt: string | null;
  bgClearedAt: string | null;
  paidAt: string | null;
  attestations: Attestation[];
  requestedForHouseholdId: number | null;
  subjectPerson: { id: number; name: string | null; householdId: number | null } | null;
  orgMembership: {
    householdId: number;
    isVolunteerFamily: boolean;
    household: { name: string | null; householdMembers: Person[] } | null;
  } | null;
  // A renewal for the year its household has said it won't renew into.
  notRenewing: boolean;
}

const STATUS_COLORS: Record<string, string> = {
  INTAKE: "gray",
  PENDING_EXTERNAL_ACTION: "blue",
  PENDING_BG_REVIEW: "grape",
  PENDING_PAYMENT: "orange",
  PENDING_BG_CLEARANCE: "grape",
  BLOCKED: "red",
  PENDING_RENEWAL: "teal",
  RENEWAL_PENDING_BG: "grape",
};

const KIND_LABELS: Record<string, string> = {
  INITIAL: "New membership",
  RENEWAL: "Renewal",
  PERSON_AGREEMENT: "Membership agreement",
  PERSON_BG: "Background check",
  KEY_VOLUNTEER_AGREEMENT: "Key Volunteer agreement",
  MEMBERSHIP_RESIGN: "Membership re-sign",
};

export const kindLabel = (kind: string) => KIND_LABELS[kind] ?? kind;

export const statusColor = (status: string) => STATUS_COLORS[status] || "gray";
// The "Not renewing" tag filters through the status filter's param, under a value no status takes.
export const NOT_RENEWING = "not-renewing";
export const statusLabel = (status: string) =>
  status === NOT_RENEWING ? "Not renewing" : status === "ARCHIVED" ? "CLOSED" : status.replace(/_/g, " ");

// A check review in the reviewer queue. ONE definition, shared with the server:
// awaitingBgReview.has — client-safe (booleans in, no Prisma).
export const awaitingBg = (r: ProcessRow) =>
  awaitingBgReview.has({ kind: r.kind as ProcessKind, status: r.status as ProcessStatus, bgConsentAt: !!r.bgConsentAt, bgClearedAt: !!r.bgClearedAt });

export const leadsOf = (r: ProcessRow) => (r.orgMembership?.household?.householdMembers ?? []).filter((p) => p.isHouseholdLead);

const openCheckReview = (p: ProcessRow) => p.kind === "PERSON_BG" && (p.status === "PENDING_BG_REVIEW" || p.status === "BLOCKED");

// A check review counts toward a household application when it is open and its subject is a
// lead with the check started, or it is unnamed and was requested for that household.
export const reviewCountsToward = (p: ProcessRow, h: ProcessRow) => {
  const householdId = h.orgMembership?.householdId;
  if (householdId === undefined || !openCheckReview(p)) return false;
  if (!p.subjectPerson) return p.requestedForHouseholdId === householdId;
  const subjectId = p.subjectPerson.id;
  return !!p.bgConsentAt && leadsOf(h).some((l) => l.id === subjectId);
};

// A household's check is started when an open review counts toward its application, or the
// application carries the legacy flag. Mirrors householdCheckStarted on the server, from rows
// this page already has.
export const householdCheckStarted = (r: ProcessRow, rows: readonly ProcessRow[]) => {
  if (r.orgMembership?.householdId === undefined) return false;
  return !!r.bgConsentAt || rows.some((p) => reviewCountsToward(p, r));
};

// The check reviews a household application waits on.
export const reviewsFor = (h: ProcessRow, rows: readonly ProcessRow[]) => rows.filter((p) => reviewCountsToward(p, h));

const openHouseholdApplication = (h: ProcessRow) =>
  h.kind !== "PERSON_BG" && !!h.orgMembership && !h.bgClearedAt && h.status !== "ACTIVE" && h.status !== "ARCHIVED";

// The open household applications a check review counts toward.
export const applicationsFor = (p: ProcessRow, rows: readonly ProcessRow[]) =>
  rows.filter((h) => openHouseholdApplication(h) && reviewCountsToward(p, h));

// A household application with its check started and not cleared waits on its people's check reviews.
export const waitingOnCheckReview = (r: ProcessRow, rows: readonly ProcessRow[]) =>
  r.kind !== "PERSON_BG" && !!r.orgMembership && !r.bgClearedAt && r.status !== "BLOCKED" && householdCheckStarted(r, rows);

// Mirror archiveApplication's and recordRefund's gates; the server re-checks.
export const closable = (r: ProcessRow) => !r.paidAt && (CLOSABLE_STATUSES as readonly string[]).includes(r.status);
export const refundable = (r: ProcessRow) => refundableApplication.has({ status: r.status, paidAt: !!r.paidAt });

// An awaiting review only ever holds APPROVE attestations (any REJECT blocks it).
export const approvals = (r: ProcessRow) => r.attestations.filter((a) => a.result === "APPROVE").length;

// A blocked household application with nobody in its household under a blocked check
// review: whoever's rejection blocked it has left. The server re-checks.
export const releasable = (r: ProcessRow, rows: readonly ProcessRow[]) =>
  r.kind !== "PERSON_BG" && r.status === "BLOCKED" && !!r.orgMembership &&
  !rows.some((p) => p.kind === "PERSON_BG" && p.status === "BLOCKED" && p.subjectPerson?.householdId === r.orgMembership?.householdId);

// Blocked rows, one per rejection: a household application blocked by a listed check
// review shares that review's rejection, so only the review counts.
export const blockedCount = (rows: readonly ProcessRow[]) =>
  rows.filter((r) => r.status === "BLOCKED" && (r.kind === "PERSON_BG" || !r.orgMembership || releasable(r, rows))).length;

const householdName = (householdId: number, hh: NonNullable<ProcessRow["orgMembership"]>["household"]) => {
  const parents = (hh?.householdMembers || []).filter((p) => p.isHouseholdLead).map((p) => p.name || p.email).filter(Boolean);
  return hh?.name || parents.join(" & ") || `Household #${householdId}`;
};

// A per-person process has no household; it is named for its subject person. A check
// review naming nobody yet is named for the household it was requested for, read off
// that household's own application row in `rows`.
export const processLabel = (r: ProcessRow, rows: readonly ProcessRow[] = []) => {
  if (!r.orgMembership && r.subjectPerson) return r.subjectPerson.name || `Person #${r.subjectPerson.id}`;
  if (!r.orgMembership && r.requestedForHouseholdId !== null) {
    const householdId = r.requestedForHouseholdId;
    const own = rows.find((h) => h.orgMembership?.householdId === householdId && h.orgMembership.household);
    return `${householdName(householdId, own?.orgMembership?.household ?? null)} — person not yet named`;
  }
  if (!r.orgMembership) return "Household #?";
  return householdName(r.orgMembership.householdId, r.orgMembership.household);
};
