import type { HouseholdStatus } from "@/lib/membership/householdStatus";
import { awaitingBgReview, closeRefusal, refundableApplication, type ProcessKind, type ProcessStatus } from "@/lib/membership/lifecycle";
import { cancelSignatureRefusal } from "@/lib/membership/rules/cancelSignature";
import { HELD_REJECTION_CLOSE_REFUSAL, deniedReviewRefusal, resetRequestRefusal, resetTarget } from "@/lib/membership/rules/checkReviewReset";
import { rejectionState, type RejectionState } from "@/lib/membership/rules/checkReview";
import { DENIED_RELEASE_REFUSAL } from "@/lib/membership/rules/departedRelease";
import { reopenBar } from "@/lib/membership/rules/reopenApplication";

export interface Person {
  id: number;
  name: string | null;
  email: string | null;
  isHouseholdLead: boolean;
}
export interface Attestation {
  id: number;
  result: "APPROVE" | "REJECT";
  subjectPersonId: number | null;
  isMarkedVolunteerFamily: boolean;
}
type HouseholdStanding = { orgMembership?: { status: HouseholdStatus } | null };
export interface HouseholdView extends HouseholdStanding {
  name: string | null;
  householdMembers: Person[];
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
  // The membership year the application was opened for; null on per-person kinds other than an agreement.
  membershipYear: number | null;
  attestations: Attestation[];
  requestedForHouseholdId: number | null;
  requestedForHousehold: HouseholdView | null;
  subjectPerson: { id: number; name: string | null; householdId: number | null; household?: HouseholdStanding | null } | null;
  orgMembership: {
    householdId: number;
    status: HouseholdStatus;
    isVolunteerFamily: boolean;
    household: HouseholdView | null;
  } | null;
  // A renewal for the year its household has said it won't renew into.
  notRenewing: boolean;
  // The Board recorded the signature by hand, rather than the e-signature service.
  boardRecordedSignature: boolean;
  // A closed check review whose last close was the Board's wrong-person close.
  closedAsWrongPerson: boolean;
  // A blocked application that a person's check review blocked.
  blockedByCheckReview: boolean;
  // A check review that still carries a rejection it was sent back after.
  holdsRejection: boolean;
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
  PENDING_REFUND: "red",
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
const STATUS_LABELS: Record<string, string> = { [NOT_RENEWING]: "Not renewing", ARCHIVED: "CLOSED", PENDING_REFUND: "REFUND OWED" };
export const statusLabel = (status: string) => STATUS_LABELS[status] ?? status.replace(/_/g, " ");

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

// A household's check is started when an open review counts toward its application. Mirrors
// householdCheckStarted on the server, from rows this page already has.
export const householdCheckStarted = (r: ProcessRow, rows: readonly ProcessRow[]) =>
  r.orgMembership?.householdId !== undefined && rows.some((p) => reviewCountsToward(p, r));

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

const date = (iso: string | null) => (iso ? new Date(iso) : null);

// The membership status of the household a row is about: a named review follows its
// person, like applicantHousehold on the server.
const householdStatus = (r: ProcessRow): HouseholdStatus | null =>
  (r.subjectPerson ? r.subjectPerson.household?.orgMembership : r.orgMembership ?? r.requestedForHousehold?.orgMembership)?.status ?? null;

// The refusals below ask the server's own rules, as far as the row tells; the server re-checks.

// Why the Board can't reset a review, or null when it can.
export const resetRefusal = (r: ProcessRow): string | null => {
  const review = {
    kind: r.kind as ProcessKind,
    status: r.status as ProcessStatus,
    subjectPersonId: r.subjectPerson?.id ?? null,
    requestedForHouseholdId: r.requestedForHouseholdId,
    bgConsentAt: date(r.bgConsentAt),
    bgClearedAt: date(r.bgClearedAt),
    paidAt: date(r.paidAt),
    contractSignedAt: date(r.contractSignedAt),
  };
  const refusal = resetRequestRefusal(review, r.blockedByCheckReview, false);
  if (refusal) return refusal.message;
  if (householdStatus(r) === "DENIED") return deniedReviewRefusal("reset");
  // Whether the check is started only picks the step the reset lands on, not whether it is refused.
  const target = resetTarget(review, false, false);
  return target.ok ? null : target.message;
};

// Why the Board can't close a review as opened for the wrong person, or null when it can.
export const wrongPersonCloseRefusal = (r: ProcessRow): string | null =>
  householdStatus(r) === "DENIED" ? deniedReviewRefusal("closed") : null;

// Why the household's standing stops the Board releasing its application, or null.
export const releaseRefusal = (r: ProcessRow): string | null => (householdStatus(r) === "DENIED" ? DENIED_RELEASE_REFUSAL : null);

export const dismissable = (r: ProcessRow) => awaitingBg(r) && r.attestations.length === 0 && !r.holdsRejection;

export const closable = (r: ProcessRow) => closeRefusal(r.status as ProcessStatus, !!r.paidAt) === null;
// Why a review at a closable step can't be closed, or null when it can.
export const heldRejectionRefusal = (r: ProcessRow): string | null =>
  r.kind === "PERSON_BG" && r.holdsRejection ? HELD_REJECTION_CLOSE_REFUSAL : null;

export const refundable = (r: ProcessRow) => refundableApplication.has({ status: r.status, paidAt: !!r.paidAt });

const signatureRefusal = (r: ProcessRow, household: HouseholdStatus | null) =>
  cancelSignatureRefusal(
    {
      kind: r.kind as ProcessKind,
      status: r.status as ProcessStatus,
      contractSignedAt: date(r.contractSignedAt),
      paidAt: date(r.paidAt),
      signatureSource: r.boardRecordedSignature ? "BOARD_RECORDED" : null,
    },
    household,
  );
// Whether the row's signature is one the Board could cancel, whatever its household's standing.
export const signatureCancellable = (r: ProcessRow) => signatureRefusal(r, null) === null;
// Why the household's standing stops the Board cancelling it, or null.
export const cancelRefusal = (r: ProcessRow) => signatureRefusal(r, r.orgMembership?.status ?? null);

const isHouseholdKind = (r: ProcessRow) => r.kind === "INITIAL" || r.kind === "RENEWAL";

// The open row that reopening `r` would double: another application for its household, or
// for a re-sign another re-sign for its household, or for a per-person kind another of that
// kind for its person, or for a review naming nobody another such review for the household
// that asked.
const openSibling = (r: ProcessRow, openRows: readonly ProcessRow[]) =>
  openRows.find((p) => {
    if (p.id === r.id) return false;
    if (isHouseholdKind(r)) return isHouseholdKind(p) && !!r.orgMembership && p.orgMembership?.householdId === r.orgMembership.householdId;
    if (p.kind !== r.kind) return false;
    if (r.kind === "MEMBERSHIP_RESIGN") return !!r.orgMembership && p.orgMembership?.householdId === r.orgMembership.householdId;
    if (r.subjectPerson) return p.subjectPerson?.id === r.subjectPerson.id;
    return !p.subjectPerson && !!r.requestedForHouseholdId && p.requestedForHouseholdId === r.requestedForHouseholdId;
  });

// Why a closed row can't be reopened, or null when it can. `today` is an org calendar day.
export const reopenRefusal = (r: ProcessRow, openRows: readonly ProcessRow[], boundary: Date | null | undefined, today: Date): string | null => {
  const membershipStatus = householdStatus(r);
  if (r.closedAsWrongPerson) return membershipStatus === "DENIED" ? deniedReviewRefusal("reopened") : null;
  return reopenBar({
    kind: r.kind as ProcessKind,
    membershipYear: r.membershipYear,
    boundary,
    today,
    membershipStatus,
    siblingId: openSibling(r, openRows)?.id ?? null,
  });
};

// An awaiting review only ever holds APPROVE attestations (any REJECT blocks it).
export const approvals = (r: ProcessRow) => r.attestations.filter((a) => a.result === "APPROVE").length;

// A blocked household application with nobody in its household under a blocked check
// review: whoever's rejection blocked it has left. The server re-checks.
export const releasable = (r: ProcessRow, rows: readonly ProcessRow[]) =>
  r.kind !== "PERSON_BG" && r.status === "BLOCKED" && !!r.orgMembership &&
  !rows.some((p) => p.kind === "PERSON_BG" && p.status === "BLOCKED" && p.subjectPerson?.householdId === r.orgMembership?.householdId);

// What the rejection on a blocked check review stands at, or null for any other row.
export const reviewRejection = (r: ProcessRow): RejectionState | null =>
  r.kind === "PERSON_BG" && r.status === "BLOCKED" ? rejectionState(r.attestations) : null;

// Blocked rows, one per rejection: a household application blocked by a listed check
// review shares that review's rejection, so only the review counts.
export const blockedCount = (rows: readonly ProcessRow[]) =>
  rows.filter((r) => r.status === "BLOCKED" && (r.kind === "PERSON_BG" || !r.orgMembership || releasable(r, rows))).length;

const householdName = (householdId: number, hh: HouseholdView | null) => {
  const parents = (hh?.householdMembers || []).filter((p) => p.isHouseholdLead).map((p) => p.name || p.email).filter(Boolean);
  return hh?.name || parents.join(" & ") || `Household #${householdId}`;
};

// A per-person process has no household; it is named for its subject person. A check
// review naming nobody yet is named for the household it was requested for.
export const processLabel = (r: ProcessRow) => {
  if (!r.orgMembership && r.subjectPerson) return r.subjectPerson.name || `Person #${r.subjectPerson.id}`;
  if (!r.orgMembership && r.requestedForHouseholdId !== null) {
    return `${householdName(r.requestedForHouseholdId, r.requestedForHousehold)} — person not yet named`;
  }
  if (!r.orgMembership) return "Household #?";
  return householdName(r.orgMembership.householdId, r.orgMembership.household);
};
