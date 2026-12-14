/**
 * Non-Prisma response models for a family paying its membership fee, shipped
 * through handler() (the catalogSyntheticClassifications.ts pattern).
 *
 * MembershipPaymentLink — GET /api/membership/payment: the fee for the caller's
 * own household's application awaiting payment, its Shopify checkout link and
 * the finance contact address. `amountCents` and `financeContactEmail` are
 * `public`, the tiers of BoardSettings' fee columns and financeContactEmail.
 * `checkoutUrl` is `internal`, the tier of BoardSettings.volunteerFamilyDiscountCode,
 * which a volunteer household's link carries. `unavailable`, why there is no link
 * (the application's year has ended, has no product, or the store couldn't be
 * reached), is `public`: it names only a membership year, the tier of
 * OrgMembershipProcess.appliesToYear.
 *
 * PaymentPlanRequestResult — POST /api/membership/request-payment-plan:
 * `{ success: true }`, a constant that names no household, application or person.
 *
 * Every tier is pinned by __tests__/membership-payment-routes.test.ts.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  MembershipPaymentLink: {
    amountCents: "public",
    checkoutUrl: "internal",
    unavailable: "public",
    financeContactEmail: "public",
  },
  PaymentPlanRequestResult: {
    success: "public",
  },
} as const;

export const relations = {} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
