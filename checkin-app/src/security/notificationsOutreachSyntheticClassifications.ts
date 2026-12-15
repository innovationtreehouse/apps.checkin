/**
 * Non-Prisma response models the in-app notification counts and the outreach
 * send panel ship through handler() (the catalogSyntheticClassifications.ts
 * pattern). They keep each route's wire shape and list only the fields that
 * leave.
 *
 * Notifications — GET /api/notifications: the caller's role-relevant counts,
 * one relation per domain.
 *
 * MembershipNotificationCounts — applications a reviewer may attest
 * (`pendingReviews`) and BLOCKED applications (`blocked`), counts over
 * OrgMembershipProcess' `internal` status; open payment problems
 * (`openPaymentExceptions`), a count over PaymentException's `internal`
 * status. Aggregates, `internal`.
 *
 * EmergencyContactNotificationCounts — households with no valid emergency
 * contact, a count over the same rows as the membership audit list. An
 * aggregate, `internal`.
 *
 * OutreachStatus — GET /api/outreach/status: the in-flight send and the last
 * completed one, each an OutreachSend or null.
 *
 * OutreachSend — a BulkSend row, every column `internal` as on BulkSend, and
 * its `counts`.
 *
 * OutreachSendCounts — the send's items per BulkSendItem status, and their
 * total. A message handed to the email outbox counts by its outbox row:
 * `stuck` (failed or unconfirmed, waiting on the Problems list) and
 * `dismissed` (dismissed there). Aggregates over BulkSendItem's and
 * EmailOutbox's `internal` status.
 *
 * None of these models is row-scoped: the views that read them grant
 * `everyones` tokens or none.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  Notifications: {},
  MembershipNotificationCounts: {
    pendingReviews: "internal",
    blocked: "internal",
    openPaymentExceptions: "internal",
  },
  EmergencyContactNotificationCounts: {
    householdsMissingValidContact: "internal",
  },
  OutreachStatus: {},
  OutreachSend: {
    id: "internal",
    emailType: "internal",
    audience: "internal",
    senderId: "internal",
    startedAt: "internal",
    completedAt: "internal",
  },
  OutreachSendCounts: {
    queued: "internal",
    sent: "internal",
    failed: "internal",
    skipped_denied: "internal",
    skipped_not_member: "internal",
    skipped_not_audience: "internal",
    sending: "internal",
    stuck: "internal",
    dismissed: "internal",
    total: "internal",
  },
} as const;

export const relations = {
  Notifications: {
    membership: { model: "MembershipNotificationCounts", isList: false },
    emergencyContacts: { model: "EmergencyContactNotificationCounts", isList: false },
  },
  OutreachStatus: {
    inFlight: { model: "OutreachSend", isList: false },
    lastCompleted: { model: "OutreachSend", isList: false },
  },
  OutreachSend: {
    counts: { model: "OutreachSendCounts", isList: false },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
