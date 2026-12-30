import type { StructuredAddress } from '@/lib/address';
import type { BgStatus } from '@/lib/membership/bgStatus';
import { isValidPhone, PHONE_ERROR } from '@/lib/phone';
import { EMAIL_ERROR, isValidEmail } from '@/lib/emergencyContacts/identity';
import { calculateAge, parseDateOnly } from '@/lib/time';
import { changesAge, InvalidDobError, leavesAgeUnknown, normalizeAdultDob } from '@/lib/person/adultDob';
import type { AgeFacts } from '@/lib/programAge';

export type HouseholdMember = { id: number; name?: string; nickname?: string | null; email?: string; dateOfBirth?: string; phone?: string; isDeclaredAdult?: boolean; ageToCome?: AgeFacts['ageToCome']; allergies?: string | null; isHouseholdLead?: boolean; emailLocked?: boolean; bgStatus?: { personId: number; status?: BgStatus } };
export type EmergencyContact = { id: number; name: string; phone: string; email?: string | null; relationship?: string | null; priority: number; invalid: boolean };
export type OrgMembership = { status?: string; memberSince?: string; isVolunteerFamily?: boolean; notRenewingYear?: number | null };
export type HouseholdData = {
  id?: number;
  name?: string;
  householdMembers?: HouseholdMember[];
  orgMembership?: OrgMembership | null;
} & Partial<StructuredAddress> | null;
export type HouseholdAnswer = { household: HouseholdData; boardReplyTo?: string | null; validUntil?: string | null };

export type ContactWarning = { message: string } | null | undefined;
export type MemberAnswer = { message?: string; warning?: { message: string } | null; leadRejection?: string; member?: HouseholdMember } | null;

export type MemberFieldErrors = { name?: string; email?: string; dob?: string; phone?: string };

const DOB_ERROR = "Date of birth is required for anyone under 25.";

/** An edit's age error, judged as the member route judges it: only a change that removes the age on file is refused. */
function editedAgeError(f: { dob: string; over25: boolean }, member: Pick<HouseholdMember, 'dateOfBirth' | 'isDeclaredAdult'>, today: Date): string | undefined {
  const onFile = { dateOfBirth: parseDateOnly(member.dateOfBirth), isDeclaredAdult: !!member.isDeclaredAdult };
  try {
    const age = normalizeAdultDob(f.over25 ? "" : f.dob, today, f.over25, onFile.dateOfBirth);
    return changesAge(age, onFile) && leavesAgeUnknown(age, onFile) ? DOB_ERROR : undefined;
  } catch (e) {
    if (e instanceof InvalidDobError) return e.message;
    throw e;
  }
}

// Shared client validation for the member add/edit forms. Returns red-ring +
// subtext errors keyed by field; empty object means valid. Without `edit`, the
// member is new and needs an age.
export function validateHouseholdMemberFields(
  f: { name: string; email: string; dob: string; over25: boolean; phone?: string },
  edit?: { onFile: Pick<HouseholdMember, 'dateOfBirth' | 'isDeclaredAdult'>; today: Date },
) {
  const e: MemberFieldErrors = {};
  if (!f.name.trim()) e.name = "Name is required.";
  if (f.email && !isValidEmail(f.email)) e.email = EMAIL_ERROR;
  const dobError = edit ? editedAgeError(f, edit.onFile, edit.today) : !f.over25 && !f.dob ? DOB_ERROR : undefined;
  if (dobError) e.dob = dobError;
  if (f.phone && !isValidPhone(f.phone)) e.phone = PHONE_ERROR;
  return e;
}

// Upper-right age chip for a member card. A DoB drives an exact age; absent a
// DoB we trust the 25+ declaration, else the age is unknown and flagged red.
export function ageBadge(p: HouseholdMember, today: Date): { label: string; color: string; variant: string } {
  if (p.dateOfBirth) {
    const age = calculateAge(p.dateOfBirth, today);
    return age < 18 ? { label: `Age (${age})`, color: 'blue', variant: 'light' } : { label: 'Adult', color: 'gray', variant: 'light' };
  }
  if (p.isDeclaredAdult) return { label: 'Adult', color: 'gray', variant: 'light' };
  if (p.ageToCome) return { label: p.ageToCome === 'ADULT' ? 'Adult, exact age needed' : 'Child, birthdate needed', color: 'red', variant: 'light' };
  return { label: 'Age Unavailable', color: 'red', variant: 'filled' };
}

// The background-check status the route sends only to the person and their household lead.
export const BG_STATUS_BADGE: Record<BgStatus, { label: string; color: string }> = {
  VALID: { label: 'Background check: Valid', color: 'green' },
  EXPIRES_BEFORE_NEXT_YEAR: { label: 'Background check: Expires before upcoming year', color: 'yellow' },
  EXPIRED: { label: 'Background check: Expired', color: 'red' },
};
