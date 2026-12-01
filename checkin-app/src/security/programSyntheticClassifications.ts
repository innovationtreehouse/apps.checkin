/**
 * Non-Prisma response models the programs routes ship through handler()
 * (the catalogSyntheticClassifications.ts pattern).
 *
 * EligibleCandidate — one row of the eligible-participants staff search
 * (GET /api/programs/[id]/eligible-participants). Names only, by owner ruling:
 * id and name, plus `ageWarning`, the program's
 * age-bound label ("Too young", "Too old", "DOB missing", "Adult") or null.
 * The label is computed server-side so no date of birth leaves.
 *
 * ProgramRosterAge — one roster person's age in whole years at the program's
 * start (GET /api/programs/[id]), computed from date of birth so the date itself
 * need not ship. `age` carries the `personal` tier of Person.dateOfBirth, and
 * its scope bindings mirror Person's, so it reaches the viewers the date does.
 *
 * UnconfirmedStockRow / UnconfirmedStockSettlement — the board's unconfirmed
 * Shopify stock screen (GET /api/finance-ops/shopify-stock and its settle POST):
 * a program's parked stock change, its owed carry, when it went unconfirmed and
 * Shopify's current `available`. Board bookkeeping, so every field is `internal`.
 *
 * ProgramPaymentPlanDecision / MembershipPaymentPlanDecision — one decided
 * payment-plan request on the Past views (GET /api/finance-ops/payment-plans/past
 * and GET /api/finance-ops/membership-payment-plans/past). The outcome and its
 * date say a request existed, so they carry the request's `hardship` tier; the
 * decider is staff-action metadata, `internal`.
 *
 * CarryOverCandidate — one person on the previous run's roster, as the carry-over
 * screen lists them (GET /api/programs/[id]/carry-over): name, their place's status
 * on the previous run (paid or unpaid, never how), whether it starts ticked, and a
 * verdict against the new run ("eligible", "too old", "too young", "membership",
 * "already on run"). Admission to the new run's reservation staff is the boundary;
 * no date of birth leaves.
 *
 * ReservationBatch — the outcome of one reserve call
 * (POST /api/programs/[id]/reservations): how many places were reserved, the
 * run's confirmation deadline, and whether the call fell inside the reminder
 * window, which the reserve screen warns about.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  EligibleCandidate: {
    id: "public",
    name: "public",
    ageWarning: "public",
  },
  ProgramRosterAge: {
    personId: "public",
    age: "personal",
  },
  CarryOverCandidate: {
    personId: "public",
    name: "public",
    previousStatus: "public",
    ticked: "public",
    verdict: "public",
  },
  ReservationBatch: {
    programId: "public",
    reserved: "public",
    confirmationDeadline: "public",
    insideReminderWindow: "public",
  },
  UnconfirmedStockRow: {
    programId: "internal",
    programName: "internal",
    unconfirmed: "internal",
    carry: "internal",
    unconfirmedSince: "internal",
    shopifyAvailable: "internal",
  },
  UnconfirmedStockSettlement: {
    programId: "internal",
    choice: "internal",
    amount: "internal",
    carry: "internal",
  },
  ProgramPaymentPlanDecision: {
    id: "public",
    programId: "public",
    personId: "public",
    personName: "public",
    personEmail: "pii",
    programName: "public",
    outcome: "hardship",
    decidedAt: "hardship",
    decidedById: "internal",
    decidedByName: "internal",
  },
  MembershipPaymentPlanDecision: {
    id: "public",
    processId: "public",
    householdId: "public",
    householdName: "public",
    outcome: "hardship",
    decidedAt: "hardship",
    decidedById: "internal",
    decidedByName: "internal",
  },
} as const;

export const relations = {} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  ProgramPaymentPlanDecision: ["outcome", "decidedAt"],
  MembershipPaymentPlanDecision: ["outcome", "decidedAt"],
} as const;
