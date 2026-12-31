/**
 * Non-Prisma response models the Board's Applications tab ships through
 * handler() (the catalogSyntheticClassifications.ts pattern).
 *
 * MembershipApplicationRow — one row of GET /api/membership-ops/applications:
 * the OrgMembershipProcess fields the tab reads, at OrgMembershipProcess's
 * tiers, plus `notRenewing`, true when the row is a renewal for the year its
 * household has said it won't renew into. `notRenewing` is `internal`, the
 * tier of OrgMembership.notRenewingYear it is computed from.
 * `boardRecordedSignature`, true when the Board recorded the row's signature by
 * hand, is `internal`, the tier of OrgMembershipProcess.signatureSource it is
 * computed from; the source itself is not a row field. Three more are read from
 * the row's audit history and are `internal`, the tier of AuditLog.oldData and
 * newData: `closedAsWrongPerson`, true when a closed check review was closed as
 * opened for the wrong person; `blockedByCheckReview`, true when a blocked
 * application is blocked by a person's check review; and `holdsRejection`, true
 * when a check review still carries a rejection it was sent back after. None
 * says who decided, or why. `membershipYear`,
 * the year the application was opened for, is `public`, the tier of
 * OrgMembershipProcess.membershipYear. No other process
 * field exists here, so a hardship or Shopify field cannot leave whatever the
 * route selects. `requestedForHousehold` is the household a person-level check
 * review was opened for, stripped as Household like the row's orgMembership
 * household.
 *
 * Every mirrored field's tier is pinned to its schema field's tier by
 * __tests__/membership-application-strip.test.ts.
 *
 * MembershipProductProblem — one membership year whose Shopify product families
 * with an unpaid application for that year can't pay through
 * (GET /api/membership-ops/membership-products): the year (`public`, as
 * appliesToYear), why (`internal`) and the Board's message naming the year and
 * the cause (`internal`). No field names a household or person.
 *
 * MembersExport — the Board's current-members CSV (GET
 * /api/membership-ops/members/export): the CSV text, whose rows carry Person
 * email and name (`pii`), and its row count (`public`).
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  MembershipApplicationRow: {
    id: "public",
    kind: "public",
    status: "internal",
    createdAt: "public",
    zohoEnvelopeId: "internal",
    contractSignedAt: "internal",
    bgConsentAt: "internal",
    bgClearedAt: "internal",
    paidAt: "internal",
    requestedForHouseholdId: "public",
    membershipYear: "public",
    notRenewing: "internal",
    boardRecordedSignature: "internal",
    closedAsWrongPerson: "internal",
    blockedByCheckReview: "internal",
    holdsRejection: "internal",
  },
  MembershipProductProblem: {
    year: "public",
    cause: "internal",
    message: "internal",
  },
  MembersExport: {
    csv: "pii",
    count: "public",
  },
} as const;

export const relations = {
  MembershipApplicationRow: {
    attestations: { model: "BackgroundCheckAttestation", isList: true },
    subjectPerson: { model: "Person", isList: false },
    orgMembership: { model: "OrgMembership", isList: false },
    requestedForHousehold: { model: "Household", isList: false },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
