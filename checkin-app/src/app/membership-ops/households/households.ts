import type { HouseholdStatus } from '@/lib/membership/householdStatus';

export type GrantYear = { year: number; label: string };

// What a click on the year's control does: map a payment to the application
// awaiting it, or open a renewal or joining application for the family to complete.
export type GrantEffect = "grant" | "openRenewal" | "openApplication";
// `appliedFor` is the year the application a grant pays was opened for;
// `expectedStatus` is the household status the row showed, which the grant applies to.
export type PendingGrant = { effect: GrantEffect; year: GrantYear; expectedStatus: HouseholdStatus; appliedFor?: number | null };

export const EFFECT_VERB: Record<GrantEffect, string> = {
  grant: "Grant",
  openRenewal: "Open renewal",
  openApplication: "Open application",
};

export type Household = {
  id: number;
  name?: string | null;
  // Set only on an archived household, listed when the Board shows archived households.
  archivedAt?: string | null;
  orgMembership?: { status: HouseholdStatus; memberSince?: string | null } | null;
  // The live year is already settled: the member paid, or the Board granted it.
  settledForComingYear?: boolean;
  validUntil?: string | null;
  householdMembers?: { id: number; name?: string | null; email?: string | null; isBoardMember?: boolean; isHouseholdLead?: boolean; emailUndeliverableAt?: string | null }[] | null;
  // An application (joining or renewing) is at PENDING_PAYMENT: granting certifies it.
  awaitingPayment?: boolean;
  // The year the application awaiting payment was opened for.
  awaitingPaymentYear?: number | null;
  // The step of an application still before payment, which no grant can pay yet.
  applicationStep?: string | null;
  bgValidUntil?: string | null;
  // The household has said it won't renew into `year`, on `since`.
  notRenewing?: { year: number; since: string } | null;
};

export const householdName = (h: Pick<Household, "id" | "name">) => h.name || `Household #${h.id}`;
