/**
 * Non-Prisma response models the agreement-version routes ship through
 * handler() (the catalogSyntheticClassifications.ts pattern).
 *
 * AgreementVersion — one adopted version of the membership agreement or the
 * Key Volunteer Agreement: its number, file key, fingerprint, size and page
 * count, the minimum it set, the Board's re-sign timing and note, and when it
 * was adopted. Rows of GET /api/settings/membership/agreement-versions, and the
 * `version` inside an adoption.
 *
 * AgreementVersionAdoption — the Board's adoption (POST
 * /api/settings/membership/agreement-versions): whether it was confirmed or is
 * the preview, the version it adopts, the minimum it replaced, and how many open
 * requests it cancelled and agreements it opened. No person leaves.
 *
 * AgreementResignRow — one entry on the needs-to-re-sign list (GET
 * /api/membership-audit/agreement-resign): a household owing a lead's re-sign,
 * or an adult owing their own agreement, below the membership minimum. Names
 * are `public` as Person.name and Household.name are; the versions and whether a
 * request is open are `internal`, as OrgMembershipProcess.agreementVersion is.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  AgreementVersion: {
    document: "internal",
    version: "internal",
    s3Key: "internal",
    sha256: "internal",
    byteSize: "internal",
    pageCount: "internal",
    minimumVersion: "internal",
    resignTiming: "internal",
    note: "internal",
    adoptedAt: "internal",
  },
  AgreementVersionAdoption: {
    adopted: "internal",
    previousMinimumVersion: "internal",
    requestsCancelled: "internal",
    agreementsOpened: "internal",
  },
  AgreementResignRow: {
    kind: "public",
    householdId: "public",
    householdName: "public",
    personId: "public",
    personName: "public",
    signedVersion: "internal",
    minimumVersion: "internal",
    requestOpen: "internal",
  },
} as const;

export const relations = {
  AgreementVersionAdoption: {
    version: { model: "AgreementVersion", isList: false },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
