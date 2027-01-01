/**
 * Non-Prisma response models the programs routes ship through handler()
 * (the catalogSyntheticClassifications.ts pattern).
 *
 * EligibleCandidate — one row of the eligible-participants staff search
 * (GET /api/programs/[id]/eligible-participants). Names only, by owner ruling:
 * id and name, plus `ageWarning`, the program's
 * age-bound label ("Too young", "Too old", "DOB missing", "Adult") or null.
 * The label is computed server-side so no date of birth leaves.
 * `ownHousehold` is true when the row's person is the viewer or in the viewer's
 * household; it tells a viewer only about their own, so it is `public`.
 *
 * ProgramRosterAge — one roster person's age in whole years at the program's
 * start (GET /api/programs/[id]), computed from date of birth so the date itself
 * need not ship. `age` carries the `personal` tier of Person.dateOfBirth, and
 * its scope bindings mirror Person's, so it reaches the viewers the date does.
 *
 * ProgramStaffCheck — whether one of a run's volunteers or administrators has a
 * lapsed background check (GET /api/programs/[id]), as a yes or no: no check
 * date or result ships. It derives from Person.lastBackgroundCheck, so
 * `bgCheckLapsed` carries that field's `internal` tier; the run's leader reaches
 * it through their_led_program_staff, bound on `programId`.
 * `ownHousehold` is true when that person is the viewer or in the viewer's
 * household; it is `internal`, so it reaches the roles that may change volunteers.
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
 * ProgramSaved — the outcome of one program edit (PATCH /api/programs/[id]): the
 * program's id, plus a warning (a Shopify stock or price sync that did not land;
 * the save stands) or a notice (the sale reopened but the public product stays
 * hidden), each absent when there is none. The edit form reloads the program
 * through GET /api/programs/[id] after a save, so no Program row ships here.
 *
 * ProgramCopyNotice — the outcome of "Start next run" (POST
 * /api/programs/[id]/next-run): the new run's id, and a notice naming what the
 * copy left out or changed (volunteers of archived households, core volunteers
 * who are not known adults, the store products still to sync), or null.
 *
 * ProgramReservationSetup — whether a run's leader has saved its confirmation
 * reminder schedule (GET /api/programs/[id]). Reserving and opening wait for it;
 * the save time itself (Program.confirmationRemindersSetAt) stays internal.
 * `viewerAdministers` says whether the caller is viewing as one of the program's
 * administrators, which opens its reservation screens; it describes the caller only.
 *
 * ProgramCatalogRow — one program in the public catalog (GET /api/programs): the
 * Program columns of tier `public`, each at its column's tier, and
 * `enrollmentClosedBy`, why a new claim would be refused ("FULL", "SALE_ENDED",
 * "CLOSED") or null. That reason is computed from public columns and the
 * enrolled count the catalog already shows, so it is `public` too.
 * `viewerAdministers` says only whether the caller is an administrator of that
 * program, never who else is. The row's `_count` gates on the real
 * ProgramParticipant, ProgramVolunteer and Event models.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  ProgramCatalogRow: {
    id: "public",
    name: "public",
    leadMentorId: "public",
    startAt: "public",
    endAt: "public",
    appliesToYear: "public",
    phase: "public",
    enrollmentStatus: "public",
    offSaleAt: "public",
    orgMemberOnly: "public",
    publiclyVisible: "public",
    announceOnOpen: "public",
    minAge: "public",
    maxAge: "public",
    maxParticipants: "public",
    orgMemberPriceCents: "public",
    nonOrgMemberPriceCents: "public",
    shopifyProductId: "public",
    shopifyVariantId: "public",
    claimantShopifyProductId: "public",
    claimantShopifyVariantId: "public",
    previousRunId: "public",
    ongoing: "public",
    reservationsEnabled: "public",
    confirmationDeadline: "public",
    confirmationReminderDays: "public",
    enrollmentClosedBy: "public",
    viewerAdministers: "public",
  },
  EligibleCandidate: {
    id: "public",
    name: "public",
    ageWarning: "public",
    ownHousehold: "public",
  },
  ProgramRosterAge: {
    personId: "public",
    age: "personal",
  },
  ProgramStaffCheck: {
    personId: "public",
    programId: "public",
    bgCheckLapsed: "internal",
    ownHousehold: "internal",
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
  ProgramCopyNotice: {
    programId: "public",
    notice: "public",
  },
  ProgramReservationSetup: {
    programId: "public",
    remindersSaved: "public",
    viewerAdministers: "public",
  },
  ProgramSaved: {
    programId: "public",
    warning: "public",
    notice: "public",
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

export const relations = {
  ProgramCatalogRow: {
    participants: { model: "ProgramParticipant", isList: true },
    volunteers: { model: "ProgramVolunteer", isList: true },
    events: { model: "Event", isList: true },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {
  ProgramPaymentPlanDecision: ["outcome", "decidedAt"],
  MembershipPaymentPlanDecision: ["outcome", "decidedAt"],
} as const;
