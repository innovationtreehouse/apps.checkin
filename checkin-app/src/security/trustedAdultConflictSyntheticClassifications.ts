/**
 * Non-Prisma response model GET /api/safety/trusted-adults/conflicts ships
 * through handler() (the catalogSyntheticClassifications.ts pattern).
 *
 * TrustedAdultViewerConflict — one row per link in the board's trusted-adult
 * queue: whether the conflict-of-interest rule bars the viewer from deciding
 * it. The server reads the viewer's household contacts to decide, so the page
 * never needs them. `trustedAdultId` is the link's id, `public` as on
 * TrustedAdult; `conflict` is `internal`.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  TrustedAdultViewerConflict: {
    trustedAdultId: "public",
    conflict: "internal",
  },
} as const;

export const relations = {} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
