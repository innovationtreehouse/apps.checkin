import type { InKindMatchState } from "../generated/prisma/enums";

/** What the app does with a gift of goods in one QuickBooks match state; other conditions still apply. */
interface InKindMatchRules {
  /** The drain posts it again on its own: a post a run could not finish, or lines that may now have their accounts. */
  drainPosts: boolean;
  /** Finance may book it, retry its failed post, or set a line's account. */
  heldForFinance: boolean;
  /** Finance may match it to entries by id, or skip it. */
  mayMatchOrSkip: boolean;
  /** A booking in this state puts its side of the gift in QuickBooks. */
  sideBooked: boolean;
  /** The gift is in QuickBooks, on its way there, or settled outside the app: its lines' accounts aren't re-checked. */
  accountsSettled: boolean;
  /** The drift check re-reads its QuickBooks entries. */
  driftChecked: boolean;
}

/** Every state answers every question, so adding a state or a question does not compile until each has an answer. */
export const IN_KIND_MATCH_RULES: Record<InKindMatchState, InKindMatchRules> = {
  // Not in QuickBooks and the drain may not create it: closed books, or before switch-on.
  UNBOOKED: {
    drainPosts: false, heldForFinance: true, mayMatchOrSkip: true,
    sideBooked: false, accountsSettled: false, driftChecked: false,
  },
  NEEDS_FINANCE: {
    drainPosts: false, heldForFinance: true, mayMatchOrSkip: true,
    sideBooked: false, accountsSettled: false, driftChecked: false,
  },
  // A line no account rule or hand-set account books.
  NEEDS_ACCOUNT: {
    drainPosts: true, heldForFinance: true, mayMatchOrSkip: true,
    sideBooked: false, accountsSettled: false, driftChecked: false,
  },
  POST_FAILED: {
    drainPosts: true, heldForFinance: true, mayMatchOrSkip: true,
    sideBooked: false, accountsSettled: false, driftChecked: false,
  },
  // A held entry is gone or changed in QuickBooks: never booked again, only matched or skipped.
  DRIFT: {
    drainPosts: false, heldForFinance: false, mayMatchOrSkip: true,
    sideBooked: false, accountsSettled: false, driftChecked: false,
  },
  MATCHED: {
    drainPosts: false, heldForFinance: false, mayMatchOrSkip: false,
    sideBooked: true, accountsSettled: true, driftChecked: true,
  },
  CREATED: {
    drainPosts: false, heldForFinance: false, mayMatchOrSkip: false,
    sideBooked: true, accountsSettled: true, driftChecked: true,
  },
  // Claimed by a post whose QuickBooks call is in flight. A claim gone stale is the drain's own case.
  POSTING: {
    drainPosts: false, heldForFinance: false, mayMatchOrSkip: false,
    sideBooked: false, accountsSettled: true, driftChecked: false,
  },
  // Finance settled it outside the app, with a reason.
  DISMISSED: {
    drainPosts: false, heldForFinance: false, mayMatchOrSkip: false,
    sideBooked: false, accountsSettled: true, driftChecked: false,
  },
};

export type InKindMatchRule = keyof InKindMatchRules;

/** The states a rule holds for. */
export function inKindStatesWhere(rule: InKindMatchRule): InKindMatchState[] {
  return (Object.keys(IN_KIND_MATCH_RULES) as InKindMatchState[]).filter((state) => IN_KIND_MATCH_RULES[state][rule]);
}
