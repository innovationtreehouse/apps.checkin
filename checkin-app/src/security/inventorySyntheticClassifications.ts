/**
 * Non-Prisma response models the inventory library ships through handler()
 * (the catalogSyntheticClassifications.ts pattern).
 *
 * The paginated inventory lists each have a `.../count` endpoint returning a
 * scalar total that no Prisma model carries, and handler()'s stripper drops any
 * bag key that isn't a known model. One shared shape serves every inventory
 * count route.
 *
 * `total` is `public`: a row count of a list the caller is already admitted to,
 * exposing no actor attribution or free text. `truncated` is `public`: whether
 * the org-items search left out catalog name matches past its cap, a flag about
 * the caller's own query. No relations.
 *
 * Hand-authored, not generated: it describes an API response, not a table. This
 * is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  InventoryCount: {
    total: "public",
    truncated: "public",
  },
} as const;

export const relations = {} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
