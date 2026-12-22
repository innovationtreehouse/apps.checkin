/**
 * Non-Prisma response models the board's compliance dashboard, the household
 * ops list and detail, and the person-merge preview ship through handler()
 * (the catalogSyntheticClassifications.ts pattern). They keep each route's wire
 * shape and list only the fields that leave. A field computed from several
 * columns takes the strictest of their tiers.
 *
 * CompliancePage — GET /api/membership-audit/compliance: its nine lists and
 * the upcoming-lapses answer.
 *
 * ComplianceHousehold — a household out of compliance: Household's id and
 * name; `reasons`, read from OrgMembership.status and the household's process
 * and check standings, `internal` like OrgMembershipProcess.status; and
 * `lastBackgroundCheck`, its newest lead check, at Person's `internal`. Its
 * `leads` are ComplianceLead rows: id and name `public`, phone and email `pii`.
 *
 * CompliancePerson — one row of the person lists (needing a check, missing a
 * date of birth, disputed check, awaiting an agreement, free time without an
 * agreement): Person's id, name and household id, a program's id and name, all
 * `public`. `reason` is `personal` whatever its value: one field carries every
 * reason code, and the strictest source is DOB_MISSING's Person.dateOfBirth.
 * `lastVisitAt` is Visit.arrivedAt's `personal`. `agreementYear`, the year of an
 * open individual agreement, is a membership year at OrgMembershipProcess
 * .appliesToYear's `public`. `programs` lists every program the person staffs,
 * each `{ programId, programName, role }` with role LEADER, CORE_VOLUNTEER,
 * VOLUNTEER or ADMINISTRATOR; `personal`, classified as a whole, like
 * ProgramVolunteer.isCore, which tells a core volunteer from an ordinary one.
 *
 * CompliancePositionHolder — a position holder (lib/membership/positionHolders.ts):
 * Person's id, name and household id, `public`; `positions`, whose labels name
 * the programs and runs held, budget owners and role kinds, `internal` like
 * BudgetOwner.name and PersonRole.role; `year`, Program.appliesToYear's `public`;
 * `lastBackgroundCheck`, `internal`; and `standing`, computed from the check date
 * and the age on file (NO_AGE when none), `personal` like Person.dateOfBirth.
 *
 * ComplianceUpcomingLapses — the upcoming-lapses answer
 * (lib/membership/upcomingCheckLapses.ts): `policySet`, read from BoardSettings'
 * `public` bgRecheckMonths and orgMembershipYearBoundary, and `boundary`, the
 * next membership year's start computed from that boundary, both `public`. Its
 * `people` are ComplianceUpcomingLapse rows: Person's id, name and household id,
 * `public`; `lastBackgroundCheck` and the `lapsesOn` day computed from it,
 * `internal`. A row's person is an adult today, so `lapsesOn` turns on the
 * check date alone.
 *
 * ComplianceBlanketStamp — a household clearance that stamped every lead: the
 * process and household ids and the household's name, `public`; `bgClearedAt`
 * at OrgMembershipProcess' `internal`; `consentRecorded`, read from the audit
 * log, `internal`. Its `leads` are ComplianceStampedLead rows: `name` falls back
 * to the email, so it is `pii` with `email`; `likelySubject` compares the audit
 * actor, `internal`.
 *
 * ComplianceMergeInherited — a survivor that took a merged-away record's check
 * date: Person's id and household id `public`, `name` `pii` (it falls back to
 * the email), `lastBackgroundCheck` `internal`, and `fromName`, read from
 * PersonMerge.snapshot, `pii`.
 *
 * OpsHouseholdsPage — GET /api/membership-ops/households. The list answer
 * carries `households`, `grantYears` (from the `public` year boundary) and
 * `renewalProductMissing` (whether MembershipYearVariant has the live year's
 * `internal` shopifyVariantId). The `?id=` answer carries `household`,
 * `signing` and `validUntil` (`public` like OrgMembership.status).
 *
 * OpsHousehold — a household in either answer: Household's id, name,
 * archivedAt and address at Household's tiers; the primary valid contact's
 * name, phone and email at EmergencyContact's `personal`; `bgValidUntil`, from lead
 * check dates, `internal`; `awaitingPayment`, `applicationStep` and
 * `settledForComingYear`, from process status, `internal`; `awaitingPaymentYear`,
 * the year the application awaiting payment was opened for,
 * a membership year at OrgMembershipProcess.appliesToYear's `public`; `reactivatesYear`,
 * the membership year a grant would make a revoked household active again for, `internal`
 * since it says that year was paid and the check still stands; `notRenewing`, from
 * OrgMembership.notRenewingYear and its audit row, `internal`; and
 * `validUntil`, `public`. `lastRevoke`, on a revoked household the Board can
 * reactivate, is when, by whom (a name) and why it was revoked, read from the
 * audit log, `internal` as a whole like AuditLog.newData.
 *
 * OpsHouseholdMember — a member: Person's id, name, email, isBoardMember,
 * emailUndeliverableAt, isHouseholdLead, lastBackgroundCheck, dateOfBirth and
 * isDeclaredAdult at Person's tiers; `ageToCome`, the age group staff recorded while the
 * exact age is owed, `personal` like the date of birth; `bgValidUntil` and `disputed`, from the check date and the
 * check reviews, `internal`. Its `programParticipants` are OpsMemberEnrollment
 * rows (ProgramParticipant.status) with an OpsEnrollmentProgram (Program's id
 * and name).
 *
 * OpsHouseholdMembership — the household's OrgMembership id, status,
 * memberSince and isVolunteerFamily, all `public`. OpsHouseholdLeadRef — a
 * lead's person id. OpsHouseholdSigning — the latest application's id
 * `public`, whether its envelope exists and when it was signed (`internal`
 * Zoho columns), and `signerName`, `pii` since it falls back to the email.
 *
 * MergeAnalysis — GET /api/membership-ops/people/merge/analyze:
 * `membershipBlock`, refusal messages computed from the households'
 * OrgMembership.status and member counts, `public`; `bgNotice`, the check date
 * a keeper would adopt, at Person.lastBackgroundCheck's `internal`.
 *
 * MergeSubject — each merge subject at Person's tiers. Its `_count` gates on
 * the real RawBadgeLog, Visit, ProgramParticipant and ProgramVolunteer models.
 * MergeSubjectHousehold, MergeSubjectMembership and MergeSubjectHouseholdMember
 * carry the household's id, name, membership status and each member's id,
 * name and lead flag, all `public`.
 *
 * MergeCollision — one reason the merge would collide: `type` and `message`
 * are `personal`, since the open-visit collision reads Visit.departedAt; the
 * messages otherwise name programs, tools and events. `attestationIds` are
 * BackgroundCheckAttestation ids, `public`.
 *
 * None of these models is row-scoped: the views that read them grant
 * `everyones` tokens.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  CompliancePage: {},
  ComplianceHousehold: {
    id: "public",
    name: "public",
    reasons: "internal",
    lastBackgroundCheck: "internal",
  },
  ComplianceLead: {
    id: "public",
    name: "public",
    phone: "pii",
    email: "pii",
  },
  CompliancePerson: {
    personId: "public",
    name: "public",
    householdId: "public",
    programId: "public",
    programName: "public",
    reason: "personal",
    lastVisitAt: "personal",
    agreementYear: "public",
    programs: "personal",
  },
  CompliancePositionHolder: {
    personId: "public",
    name: "public",
    householdId: "public",
    positions: "internal",
    year: "public",
    lastBackgroundCheck: "internal",
    standing: "personal",
  },
  ComplianceUpcomingLapses: {
    policySet: "public",
    boundary: "public",
  },
  ComplianceUpcomingLapse: {
    personId: "public",
    name: "public",
    householdId: "public",
    lastBackgroundCheck: "internal",
    lapsesOn: "internal",
  },
  ComplianceBlanketStamp: {
    processId: "public",
    householdId: "public",
    householdName: "public",
    bgClearedAt: "internal",
    consentRecorded: "internal",
  },
  ComplianceStampedLead: {
    personId: "public",
    name: "pii",
    email: "pii",
    likelySubject: "internal",
  },
  ComplianceMergeInherited: {
    personId: "public",
    name: "pii",
    householdId: "public",
    lastBackgroundCheck: "internal",
    fromName: "pii",
  },
  OpsHouseholdsPage: {
    grantYears: "public",
    renewalProductMissing: "internal",
    validUntil: "public",
  },
  OpsHousehold: {
    id: "public",
    name: "public",
    archivedAt: "public",
    line1: "internal",
    line2: "internal",
    city: "internal",
    state: "internal",
    postalCode: "internal",
    emergencyContactName: "personal",
    emergencyContactPhone: "personal",
    emergencyContactEmail: "personal",
    bgValidUntil: "internal",
    awaitingPayment: "internal",
    awaitingPaymentYear: "public",
    applicationStep: "internal",
    settledForComingYear: "internal",
    reactivatesYear: "internal",
    notRenewing: "internal",
    validUntil: "public",
    lastRevoke: "internal",
  },
  OpsHouseholdMember: {
    id: "public",
    name: "public",
    email: "pii",
    isBoardMember: "public",
    emailUndeliverableAt: "internal",
    isHouseholdLead: "public",
    lastBackgroundCheck: "internal",
    dateOfBirth: "personal",
    isDeclaredAdult: "internal",
    ageToCome: "personal",
    bgValidUntil: "internal",
    disputed: "internal",
  },
  OpsMemberEnrollment: {
    status: "public",
  },
  OpsEnrollmentProgram: {
    id: "public",
    name: "public",
  },
  OpsHouseholdMembership: {
    id: "public",
    status: "public",
    memberSince: "public",
    isVolunteerFamily: "public",
  },
  OpsHouseholdLeadRef: {
    personId: "public",
  },
  OpsHouseholdSigning: {
    processId: "public",
    contractStarted: "internal",
    contractSignedAt: "internal",
    signerName: "pii",
  },
  MergeAnalysis: {
    membershipBlock: "public",
    bgNotice: "internal",
  },
  MergeSubject: {
    id: "public",
    name: "public",
    email: "pii",
    phone: "pii",
    googleId: "pii",
    emailVerified: "internal",
    dateOfBirth: "personal",
  },
  MergeSubjectHousehold: {
    id: "public",
    name: "public",
  },
  MergeSubjectMembership: {
    status: "public",
  },
  MergeSubjectHouseholdMember: {
    id: "public",
    name: "public",
    isHouseholdLead: "public",
  },
  MergeCollision: {
    type: "personal",
    message: "personal",
    attestationIds: "public",
  },
} as const;

export const relations = {
  CompliancePage: {
    households: { model: "ComplianceHousehold", isList: true },
    peopleNeedingBgCheck: { model: "CompliancePerson", isList: true },
    peopleMissingDob: { model: "CompliancePerson", isList: true },
    peopleWithDisputedCheck: { model: "CompliancePerson", isList: true },
    positionHolders: { model: "CompliancePositionHolder", isList: true },
    upcomingLapses: { model: "ComplianceUpcomingLapses", isList: false },
    blanketStamped: { model: "ComplianceBlanketStamp", isList: true },
    mergeInheritedBgChecks: { model: "ComplianceMergeInherited", isList: true },
    peopleAwaitingAgreement: { model: "CompliancePerson", isList: true },
    peopleFreeTimeWithoutAgreement: { model: "CompliancePerson", isList: true },
  },
  ComplianceHousehold: {
    leads: { model: "ComplianceLead", isList: true },
  },
  ComplianceUpcomingLapses: {
    people: { model: "ComplianceUpcomingLapse", isList: true },
  },
  ComplianceBlanketStamp: {
    leads: { model: "ComplianceStampedLead", isList: true },
  },
  OpsHouseholdsPage: {
    households: { model: "OpsHousehold", isList: true },
    household: { model: "OpsHousehold", isList: false },
    signing: { model: "OpsHouseholdSigning", isList: false },
  },
  OpsHousehold: {
    householdMembers: { model: "OpsHouseholdMember", isList: true },
    orgMembership: { model: "OpsHouseholdMembership", isList: false },
    householdLeads: { model: "OpsHouseholdLeadRef", isList: true },
  },
  OpsHouseholdMember: {
    programParticipants: { model: "OpsMemberEnrollment", isList: true },
  },
  OpsMemberEnrollment: {
    program: { model: "OpsEnrollmentProgram", isList: false },
  },
  MergeAnalysis: {
    participants: { model: "MergeSubject", isList: true },
    collisions: { model: "MergeCollision", isList: true },
  },
  MergeSubject: {
    household: { model: "MergeSubjectHousehold", isList: false },
    rawBadgeLogs: { model: "RawBadgeLog", isList: true },
    visits: { model: "Visit", isList: true },
    programParticipants: { model: "ProgramParticipant", isList: true },
    programVolunteers: { model: "ProgramVolunteer", isList: true },
  },
  MergeSubjectHousehold: {
    orgMembership: { model: "MergeSubjectMembership", isList: false },
    householdMembers: { model: "MergeSubjectHouseholdMember", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
