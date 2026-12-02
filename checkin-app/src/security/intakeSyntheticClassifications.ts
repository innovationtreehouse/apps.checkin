/**
 * Non-Prisma response models for the membership intake state
 * (lib/membership/intake.ts `getIntakeState`), which GET /api/household/intake
 * and GET /api/membership both return (the catalogSyntheticClassifications.ts
 * pattern). They keep that shape and list only the fields that leave. Each
 * field takes the tier of the column it is read from.
 *
 * IntakeState — the top level: the caller's own state. `personId` (the caller)
 * is its their_own key. `hasHousehold` and `isLead` come from Person's
 * householdId and isHouseholdLead, `membershipStatus` from OrgMembership.status,
 * `membershipLapsed` from that status and the valid-through date, and
 * `renewalNotOpenNotice` from that status, the valid-through date and the
 * year label, all `public`. `hasAdultLead`, from the leads' age declaration
 * and date of birth, is `internal` as Person.isDeclaredAdult. `mayOpenRenewal`,
 * from the household's open and settled applications, is `internal` as
 * OrgMembershipProcess.status. `hasEmergencyContact` is `personal` as
 * EmergencyContact's name and phone.
 *
 * IntakeHousehold — the caller's household: Household's id, name and address
 * at Household's tiers, and its primary emergency contact's name, phone and
 * email at EmergencyContact's `personal`. `id` is the their_households key.
 *
 * IntakeMember — a lead (primaryParent, secondaryParent) or another member
 * (children): Person's id, name, email and allergies, `dob` from dateOfBirth,
 * and `over25` from isDeclaredAdult, at Person's tiers. `id` is the
 * led_households key, and only the household lead view grants led_households,
 * so only a lead reaches the member's private fields.
 *
 * IntakeProcess — the household's open application: OrgMembershipProcess's
 * id, kind, status and isPaymentPlanRequested at its tiers. `householdId` is
 * the their_households key.
 *
 * IntakeExternal — that application's contract and background-check status
 * (lib/membership/external.ts): `contractSigned` and `contractSignedAt` from
 * contractSignedAt, `contractStarted` from zohoEnvelopeId, `bgCleared` from
 * bgClearedAt and `checkStarted` from the household's check reviews, all
 * `internal`; `signerName`, `pii` since it falls back to the signer's email;
 * `deepLinkUrl`, the background-check tool's configured consent link, `public`.
 * `householdId` is the their_households key.
 *
 * IntakePersonAgreement — the caller's own open individual agreement: its
 * OrgMembershipProcess id (`public`), `started`, from zohoEnvelopeId
 * (`internal`), and `membershipYear`, the year it is for, a membership year
 * `public` like OrgMembershipProcess.appliesToYear. `personId` is the their_own key.
 *
 * IntakeHouseholdResign — the household's open re-sign of a new agreement
 * version: its OrgMembershipProcess id (`public`) and `started`, from
 * zohoEnvelopeId (`internal`). `householdId` is the their_households key.
 *
 * IntakeOwnBackgroundCheck — the caller's own check (lib/membership/
 * checkStarted.ts): `checkStarted`, from their check reviews (`internal`), and
 * the consent `deepLinkUrl` (`public`). `personId` is the their_own key.
 *
 * Every mirrored field's tier is pinned to its schema field's tier by
 * __tests__/intake-reads.test.ts.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  IntakeState: {
    personId: "public",
    hasHousehold: "public",
    isLead: "public",
    hasAdultLead: "internal",
    membershipStatus: "public",
    membershipLapsed: "public",
    mayOpenRenewal: "internal",
    renewalNotOpenNotice: "public",
    hasEmergencyContact: "personal",
  },
  IntakeHousehold: {
    id: "public",
    name: "public",
    line1: "internal",
    line2: "internal",
    city: "internal",
    state: "internal",
    postalCode: "internal",
    emergencyContactName: "personal",
    emergencyContactPhone: "personal",
    emergencyContactEmail: "personal",
  },
  IntakeMember: {
    id: "public",
    name: "public",
    email: "pii",
    dob: "personal",
    over25: "internal",
    allergies: "personal",
  },
  IntakeProcess: {
    householdId: "public",
    id: "public",
    kind: "public",
    status: "internal",
    isPaymentPlanRequested: "hardship",
  },
  IntakeExternal: {
    householdId: "public",
    contractSigned: "internal",
    contractStarted: "internal",
    checkStarted: "internal",
    bgCleared: "internal",
    deepLinkUrl: "public",
    signerName: "pii",
    contractSignedAt: "internal",
  },
  IntakePersonAgreement: {
    personId: "public",
    id: "public",
    started: "internal",
    membershipYear: "public",
  },
  IntakeHouseholdResign: {
    householdId: "public",
    id: "public",
    started: "internal",
  },
  IntakeOwnBackgroundCheck: {
    personId: "public",
    checkStarted: "internal",
    deepLinkUrl: "public",
  },
} as const;

export const relations = {
  IntakeState: {
    household: { model: "IntakeHousehold", isList: false },
    primaryParent: { model: "IntakeMember", isList: false },
    secondaryParent: { model: "IntakeMember", isList: false },
    children: { model: "IntakeMember", isList: true },
    process: { model: "IntakeProcess", isList: false },
    external: { model: "IntakeExternal", isList: false },
    personAgreement: { model: "IntakePersonAgreement", isList: false },
    householdResign: { model: "IntakeHouseholdResign", isList: false },
    ownBackgroundCheck: { model: "IntakeOwnBackgroundCheck", isList: false },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  IntakeProcess: ["isPaymentPlanRequested"],
} as const;
