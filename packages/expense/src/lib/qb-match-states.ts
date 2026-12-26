/** What the app may do with an expense in one QuickBooks match state; other conditions still apply. */
interface QbMatchRules {
  /** The drain tries to post it. A POSTING claim gone stale is the drain's own case. */
  runPosts: boolean;
  /** It counts as waiting to post: it waits on the drain, not on a person. */
  waitingToPost: boolean;
  /** Finance's queue lists it. */
  financeQueue: boolean;
  /** Finance may link it to an existing QuickBooks entry. */
  mayMatch: boolean;
  /** Finance may skip it. */
  maySkip: boolean;
  /** Finance may retry its failed post. */
  mayRetry: boolean;
  /** A line's account may be fixed here without a hold: it is past mapping and not booked. */
  accountFixable: boolean;
  /** The entry is booked or being booked, so it is corrected in QuickBooks, not here. */
  inQuickBooks: boolean;
  /** It holds a QuickBooks entry. */
  booked: boolean;
}

export type QbMatchState =
  | "UNMATCHED" | "POSTING" | "POST_FAILED" | "NEEDS_FINANCE" | "UNBOOKED" | "AMBIGUOUS"
  | "CREATED" | "MATCHED" | "SKIPPED" | "NOT_TEST_DATA" | "TEST_DATA_REFUSED";

/** Every state answers every question, so adding a state or a question does not compile until each has an answer. */
const QB_MATCH_RULES: Record<QbMatchState, QbMatchRules> = {
  UNMATCHED: {
    runPosts: true, waitingToPost: true, financeQueue: false, mayMatch: true, maySkip: false,
    mayRetry: false, accountFixable: false, inQuickBooks: false, booked: false,
  },
  POSTING: {
    runPosts: false, waitingToPost: true, financeQueue: false, mayMatch: false, maySkip: false,
    mayRetry: false, accountFixable: false, inQuickBooks: true, booked: false,
  },
  POST_FAILED: {
    runPosts: true, waitingToPost: true, financeQueue: false, mayMatch: true, maySkip: false,
    mayRetry: true, accountFixable: true, inQuickBooks: false, booked: false,
  },
  NEEDS_FINANCE: {
    runPosts: false, waitingToPost: false, financeQueue: true, mayMatch: true, maySkip: true,
    mayRetry: true, accountFixable: true, inQuickBooks: false, booked: false,
  },
  UNBOOKED: {
    runPosts: false, waitingToPost: false, financeQueue: true, mayMatch: true, maySkip: true,
    mayRetry: false, accountFixable: true, inQuickBooks: false, booked: false,
  },
  AMBIGUOUS: {
    runPosts: false, waitingToPost: false, financeQueue: true, mayMatch: true, maySkip: true,
    mayRetry: false, accountFixable: true, inQuickBooks: false, booked: false,
  },
  CREATED: {
    runPosts: false, waitingToPost: false, financeQueue: false, mayMatch: false, maySkip: false,
    mayRetry: false, accountFixable: false, inQuickBooks: true, booked: true,
  },
  MATCHED: {
    runPosts: false, waitingToPost: false, financeQueue: false, mayMatch: false, maySkip: false,
    mayRetry: false, accountFixable: false, inQuickBooks: true, booked: true,
  },
  SKIPPED: {
    runPosts: false, waitingToPost: false, financeQueue: false, mayMatch: false, maySkip: false,
    mayRetry: false, accountFixable: false, inQuickBooks: false, booked: false,
  },
  NOT_TEST_DATA: {
    runPosts: true, waitingToPost: false, financeQueue: false, mayMatch: false, maySkip: false,
    mayRetry: false, accountFixable: false, inQuickBooks: false, booked: false,
  },
  TEST_DATA_REFUSED: {
    runPosts: true, waitingToPost: false, financeQueue: false, mayMatch: false, maySkip: false,
    mayRetry: false, accountFixable: false, inQuickBooks: false, booked: false,
  },
};

/** The states a rule holds for, as strings because the column is text. */
export function qbStatesWhere(rule: keyof QbMatchRules): string[] {
  return Object.entries(QB_MATCH_RULES).filter(([, rules]) => rules[rule]).map(([state]) => state);
}
