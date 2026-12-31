/**
 * Non-Prisma response models the household self-service reads and the people
 * search ship through handler() (the catalogSyntheticClassifications.ts
 * pattern). They keep each route's wire shape and list only the fields that
 * leave. GET /api/household/visits ships Prisma's own Visit, Person and Event.
 *
 * LeadEmergencyContact — GET /api/household/emergency-contacts: one of the
 * caller's household's contacts as lib/emergencyContacts/service.ts `present`
 * shapes it, at EmergencyContact's tiers, plus `invalid`, computed from the
 * contact's own fields and its internal conflict flag, so `internal`.
 * `householdId` is the their_households binding key in scopeBindings.ts, as on
 * HouseholdPeer.
 *
 * OnboardingStatus — GET /api/profile/onboarding-status: the caller's own
 * phone (Person's `pii`), whether they still owe one (`needsPhone`, from the
 * phone and Person.dateOfBirth's `personal`), whether they lead their
 * household (Person.isHouseholdLead, `public`), and the household's primary
 * emergency contact and whether a valid one exists, at EmergencyContact's
 * `personal`. `personId` is the their_own binding key.
 *
 * PeopleSearchPage — GET /api/people/search, search and `roster=active`
 * modes: the `people` list.
 *
 * PeopleSearchPerson — one person, at Person's tiers. `ageToCome`, the age group
 * staff recorded while the exact age is owed, is `personal` like dateOfBirth.
 * `isMember` comes from OrgMembership.status (`public`). The role flags
 * (rolesToFlags) and `year`, the roster mode's printed badge year, are `public`
 * by the owner's decision: Operations prints badges and reads the directory's
 * role pills. Only these derived fields are public; Person's and PersonRole's
 * role columns and OrgMembershipProcess.status keep their own tiers.
 * `leaderIneligibility` is the leader-eligibility reason, read from the
 * background-check date, so `internal`.
 *
 * PeopleSearchHousehold / PeopleSearchHouseholdMember — the person's household
 * (Household's id and name) and its members' id, name, email and lead flag at
 * Person's tiers. Its `orgMembership` is Prisma's OrgMembership.
 *
 * PeopleRosterYears — the `roster=years` mode: the membership years with a
 * settled process (`years`) and the current one (`current`, from the `public`
 * year boundary). `years` holds only year labels, the same label as the badge
 * year, so it is `public` like that year; OrgMembershipProcess.status keeps
 * its own tier.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  LeadEmergencyContact: {
    id: "public",
    householdId: "public",
    name: "personal",
    phone: "personal",
    email: "personal",
    relationship: "personal",
    priority: "public",
    invalid: "internal",
  },
  OnboardingStatus: {
    personId: "public",
    phone: "pii",
    needsPhone: "personal",
    isLead: "public",
    needsEmergencyContact: "personal",
    emergencyContactName: "personal",
    emergencyContactPhone: "personal",
  },
  PeopleSearchPage: {},
  PeopleSearchPerson: {
    id: "public",
    name: "public",
    nickname: "public",
    email: "pii",
    phone: "pii",
    dateOfBirth: "personal",
    ageToCome: "personal",
    isDeclaredAdult: "internal",
    lastBackgroundCheck: "internal",
    isMember: "public",
    isSysadmin: "public",
    isBoardMember: "public",
    isKeyholder: "public",
    isBackgroundCheckReviewer: "public",
    isOperations: "public",
    isInventoryManager: "public",
    isFinance: "public",
    isKeyVolunteer: "public",
    leaderIneligibility: "internal",
    year: "public",
  },
  PeopleSearchHousehold: {
    id: "public",
    name: "public",
  },
  PeopleSearchHouseholdMember: {
    id: "public",
    name: "public",
    email: "pii",
    isHouseholdLead: "public",
  },
  PeopleRosterYears: {
    years: "public",
    current: "public",
  },
} as const;

export const relations = {
  PeopleSearchPage: {
    people: { model: "PeopleSearchPerson", isList: true },
  },
  PeopleSearchPerson: {
    household: { model: "PeopleSearchHousehold", isList: false },
  },
  PeopleSearchHousehold: {
    householdMembers: { model: "PeopleSearchHouseholdMember", isList: true },
    orgMembership: { model: "OrgMembership", isList: false },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
