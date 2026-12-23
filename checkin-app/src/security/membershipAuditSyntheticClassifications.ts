/**
 * Non-Prisma response models the membership audit lists and the caller's own
 * renewal read ship through handler() (the catalogSyntheticClassifications.ts
 * pattern). They keep each route's wire shape and list only the fields that
 * leave.
 *
 * HouseholdContactPerson — a person the board or front desk reaches about a
 * household: id and name at Person's `public`, phone and email at Person's
 * `pii`. A row carries only the fields its route selects.
 *
 * MissingContactHousehold — GET /api/membership-audit/households-missing-contact:
 * a household with no valid emergency contact, Household's id and name, and its
 * `leads` and `contacts`.
 *
 * MissingContactReason — one of that household's contacts, and why it isn't
 * valid: its name and whether it has no phone number (`isPhoneMissing`) at
 * EmergencyContact's `personal`, and the name of the household member it matches
 * (`memberName`), which shows the contact's `internal` conflict flag, so
 * `internal`. The contact's own phone and email are not declared, so never leave.
 *
 * UnclaimedHousehold — GET /api/membership-audit/unclaimed-households: a
 * household no lead has claimed, or one with no lead, Household's id and name
 * (or a member's name standing in for it), and its `members` with an email.
 *
 * RenewalStatus — GET /api/membership/renewal-status: whether the caller's
 * household has a renewal awaiting confirmation (`renewalDue`, read from
 * OrgMembershipProcess' `internal` status), its due date (`dueDate`, from the
 * `public` year boundary and the renewal's year, a membership year `public` like
 * OrgMembershipProcess.appliesToYear),
 * whether that date is already past (`wasDue`, `public` like it), and whether the household
 * said it won't renew (`notRenewing`, from OrgMembership's `internal`
 * notRenewingYear).
 *
 * None of these models is row-scoped: the views that read them grant
 * `everyones` tokens, and the renewal read answers only about the caller's
 * own household.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  HouseholdContactPerson: {
    id: "public",
    name: "public",
    phone: "pii",
    email: "pii",
  },
  MissingContactHousehold: {
    id: "public",
    name: "public",
  },
  MissingContactReason: {
    id: "public",
    name: "personal",
    isPhoneMissing: "personal",
    memberName: "internal",
  },
  UnclaimedHousehold: {
    id: "public",
    name: "public",
  },
  RenewalStatus: {
    renewalDue: "internal",
    dueDate: "public",
    wasDue: "public",
    notRenewing: "internal",
  },
} as const;

export const relations = {
  MissingContactHousehold: {
    leads: { model: "HouseholdContactPerson", isList: true },
    contacts: { model: "MissingContactReason", isList: true },
  },
  UnclaimedHousehold: {
    members: { model: "HouseholdContactPerson", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
