/**
 * The Finance section: the finance queue, the expense list and the receipt flow
 * status, the bookkeeping setup screens, budgets, the held-mail queue (FINANCE alone: it shows
 * sender addresses), and every receipt with the receipt settings. FINANCE or BOARD. The expense settings sit
 * under Settings.
 */
import { EXPENSE_FINANCE_TABS, FINANCE_QUEUE_COUNT_KEY } from "@checkin/expense/nav";
import {
  HELD_MAIL_DISCARD_SOON_COUNT_KEY,
  heldMailDiscardLine,
  RECEIPT_FINANCE_NAV,
  RECEIPT_MAIL_NAV,
  UNPROCESSED_MAIL_EXPIRY_SOON_COUNT_KEY,
  unprocessedMailExpiryLine,
} from "@checkin/receipt/nav";
import type { RoleFlag } from "@/lib/roles";
import type { NavLink, NavSection, SectionLink } from "@/lib/nav/types";
import type { TodoCounts } from "@/lib/nav/todoCounts";
import { FINANCE_OR_BOARD, anyRole, firstVisibleHref } from "@/lib/nav/gates";
import { BADGE_CEILING, libraryCount, type NavBadge } from "@/components/navBadges";

export const FINANCE_ROLES = FINANCE_OR_BOARD;

export const FINANCE_REVIEW_PATH = "/finance/review";

/**
 * The one green pill: every finance queue item this viewer can act on, the receipts waiting on
 * FINANCE plus the expense tabs' actionable units. A Board member's count is the Board signatures
 * they may give. The expense side stops counting past BADGE_CEILING, so the label says only
 * "more than" there.
 */
function financeReview(c: TodoCounts | null): NavBadge | null {
  const n = libraryCount(c, "receipt", "awaitingFinance") + libraryCount(c, "expense", FINANCE_QUEUE_COUNT_KEY);
  if (n === 0) return null;
  const many = n > BADGE_CEILING ? `More than ${BADGE_CEILING} items wait` : `${n} ${n === 1 ? "item waits" : "items wait"}`;
  return { count: n, color: "treehouseGreen", label: `${many} on you in Finance review` };
}

/**
 * The mail queue's red pill: held items the daily run discards, and captured emails whose stored copy expires
 * unprocessed, within the warning window.
 */
function mailLossSoon(c: TodoCounts | null): NavBadge | null {
  const held = libraryCount(c, "receipt", HELD_MAIL_DISCARD_SOON_COUNT_KEY);
  const expiring = libraryCount(c, "receipt", UNPROCESSED_MAIL_EXPIRY_SOON_COUNT_KEY);
  const lines = [...(held > 0 ? [heldMailDiscardLine(held)] : []), ...(expiring > 0 ? [unprocessedMailExpiryLine(expiring)] : [])];
  return lines.length > 0 ? { count: held + expiring, color: "red", label: lines.join("; ") } : null;
}

/** Red while any record has waited longer than the org's threshold to post to QuickBooks; finance holders only. */
function postingAged(c: TodoCounts | null): NavBadge | null {
  const n = c?.finance?.qbPostingAged ?? 0;
  if (n === 0) return null;
  const days = c?.finance?.qbWaitWarningDays;
  return { count: n, color: "red", label: `${n} ${n === 1 ? "record has" : "records have"} waited more than ${days} days to post to QuickBooks` };
}

/** The flow status page's route admits FINANCE, BOARD or INVENTORY_MANAGER; the manager sees receiving only. */
export const RECEIPT_FLOW_ROLES: readonly RoleFlag[] = [...FINANCE_OR_BOARD, "isInventoryManager"];
export const RECEIPT_FLOW_LINK: NavLink = { name: "Flow status", href: "/receipt-flow", icon: "📊" };

const expense = (l: NavLink): SectionLink => ({ ...l, library: "expense" });
const receipt = (l: NavLink): SectionLink => ({ ...l, library: "receipt" });

export const FINANCE: NavSection = {
  id: "finance",
  label: "Finance",
  href: FINANCE_REVIEW_PATH,
  links: [
    { name: "Finance review", href: FINANCE_REVIEW_PATH, icon: "🔎", library: "receipt", badge: financeReview },
    expense(EXPENSE_FINANCE_TABS.expenses),
    receipt(RECEIPT_FLOW_LINK),
    ...EXPENSE_FINANCE_TABS.setup.map(expense),
    { name: "Budgets", href: "/budgets", icon: "💰", library: "expense" },
    { name: "Books map", href: "/books-map", icon: "🗺️", library: "expense", badge: postingAged },
    ...RECEIPT_MAIL_NAV.map((l) => ({ ...receipt(l), visible: anyRole(["isFinance"]), badge: mailLossSoon })),
    ...RECEIPT_FINANCE_NAV.map(receipt),
    receipt({ name: "Mail aliases", href: "/finance/mail-aliases", icon: "📮" }),
  ],
  visible: anyRole(FINANCE_ROLES),
  hrefFor: (u, c) => firstVisibleHref(FINANCE, u, c),
};
