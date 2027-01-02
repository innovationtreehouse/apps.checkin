import type { PositionHolderRow } from "@/lib/membership/positionHolders";
import type { HouseholdReason } from "@/lib/membership/compliance/households";
import type { UpcomingLapses } from "@/lib/membership/upcomingCheckLapses";

export type Lead = { id: number; name: string | null; phone: string | null; email: string | null };
export type Household = {
  id: number;
  name: string | null;
  reasons: HouseholdReason[];
  lastBackgroundCheck: string | null;
  leads: Lead[];
};
export const STAFF_ROLE_LABEL: Record<StaffedProgram["role"], string> = {
  LEADER: "Leader",
  CORE_VOLUNTEER: "Core volunteer",
  VOLUNTEER: "Volunteer",
  ADMINISTRATOR: "Administrator",
};
export type PersonRow = {
  personId: number;
  name: string;
  householdId: number;
  programId: number | null;
  programName: string | null;
  reason: string;
  lastVisitAt?: string;
  programs?: StaffedProgram[];
  // The membership year of the person's open individual agreement.
  agreementYear?: number | null;
};
export type StaffedProgram = { programId: number; programName: string; role: "LEADER" | "CORE_VOLUNTEER" | "VOLUNTEER" | "ADMINISTRATOR" };
export type BlanketStampedRow = {
  processId: number;
  householdId: number;
  householdName: string;
  bgClearedAt: string;
  consentRecorded: boolean;
  leads: { personId: number; name: string; email: string | null; likelySubject: boolean }[];
};
export type MergeInheritedRow = {
  personId: number;
  name: string;
  householdId: number;
  lastBackgroundCheck: string;
  fromName: string;
};
export type ComplianceAnswer = {
  households?: Household[];
  peopleNeedingBgCheck?: PersonRow[];
  peopleMissingDob?: PersonRow[];
  peopleWithDisputedCheck?: PersonRow[];
  positionHolders?: PositionHolderRow[];
  upcomingLapses?: UpcomingLapses;
  blanketStamped?: BlanketStampedRow[];
  mergeInheritedBgChecks?: MergeInheritedRow[];
  peopleAwaitingAgreement?: PersonRow[];
  peopleFreeTimeWithoutAgreement?: PersonRow[];
};
