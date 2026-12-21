// Pure nav-badge derivation, split out of AppFrame so it can be unit-tested
// without pulling in React/Mantine. AppFrame imports navBadgeFor for rendering
// and leadsAnyProgram for the "Programs I Lead" visibility gate.
import type { TodoCounts } from '@/lib/nav/todoCounts';
import type { LibraryKey } from '@/lib/libraryRelease';
import type { SectionLink, SubLink } from '@/lib/nav/types';

export type NavBadge = { count: number; color: string; label: string };

/** The most a pill shows exactly; above it, it shows "99+". */
export const BADGE_CEILING = 99;

/** A pill's text: the count, or "99+" above BADGE_CEILING. */
export function badgeText(count: number): string {
  return count > BADGE_CEILING ? `${BADGE_CEILING}+` : String(count);
}

/** One count a library's provider reported (0 when absent: not visible, failed, or unregistered). */
export function libraryCount(counts: TodoCounts | null, lib: LibraryKey, key: string): number {
  return counts?.libraries?.[lib]?.[key] ?? 0;
}

/**
 * Folds badges to at most one per color (counts summed, labels joined), so a
 * sidebar entry never shows two same-color pills side by side.
 */
export function foldBadges(badges: NavBadge[]): NavBadge[] {
  const byColor = new Map<string, NavBadge>();
  for (const b of badges) {
    const prev = byColor.get(b.color);
    byColor.set(b.color, prev ? { count: prev.count + b.count, color: b.color, label: `${prev.label}; ${b.label}` } : b);
  }
  return [...byColor.values()];
}

/** A sidebar entry's pills: its own navBadgeFor pills plus its tabs' and sub-tabs' pills, folded. */
export function sectionBadges(href: string, tabs: readonly SectionLink[], counts: TodoCounts | null): NavBadge[] {
  const tabBadges = tabs.flatMap((t) => [t, ...(t.subLinks ?? [])]).flatMap((t) => {
    const b = t.badge?.(counts);
    return b ? [b] : [];
  });
  return foldBadges([...navBadgeFor(href, counts), ...tabBadges]);
}

/** A single page tab's pill: the shared tabBadgeFor, else the tab's own badge function. */
function pageTabBadge(tab: SubLink, counts: TodoCounts | null): NavBadge | null {
  return tabBadgeFor(tab.href, counts) ?? tab.badge?.(counts) ?? null;
}

/**
 * A section tab's pill. A grouped tab folds its own badge with its sub-tabs'
 * pills and shows one, red first, since a tab holds a single pill.
 */
export function sectionTabBadge(tabs: readonly SectionLink[], href: string, counts: TodoCounts | null): NavBadge | null {
  const tab = tabs.find((t) => t.href === href);
  if (!tab) return tabBadgeFor(href, counts);
  if (!tab.subLinks) return pageTabBadge(tab, counts);
  const folded = foldBadges([tab.badge?.(counts) ?? null, ...tab.subLinks.map((s) => pageTabBadge(s, counts))]
    .filter((b): b is NavBadge => b !== null));
  return folded.find((b) => b.color === 'red') ?? folded[0] ?? null;
}

/** True when the caller leads ≥1 program — gates the "Programs I Lead" nav item. */
export function leadsAnyProgram(counts: TodoCounts | null): boolean {
  return !!counts?.lead && counts.lead.programs.length > 0;
}

/** Total pending attendance items across the caller's led programs (green badge count). */
export function leadPendingCount(counts: TodoCounts | null): number {
  return counts?.lead?.programs.reduce((sum, p) => sum + p.pending.length, 0) ?? 0;
}

/** Overlapping-visit conflicts across the caller's led programs (red badge count). */
export function leadConflictCount(counts: TodoCounts | null): number {
  return counts?.lead?.conflicts ?? 0;
}

/**
 * Red pill for unconfigured required membership board settings (the Shopify
 * membership variant ID, the volunteer discount code, the background-check
 * re-check interval, and the membership-year boundary). Count is 1–4, or null
 * when all are set. Red (alert) — not green/gray — because until it's fixed
 * membership checkout / renewals are broken. Shown on the Settings nav item and
 * the Membership Settings sub-tab,
 * both board/sysadmin-only (the people who can fix it). Returns null off the
 * admin surface (non-board viewers never see it).
 */
export function settingsMisconfigBadge(counts: TodoCounts | null): NavBadge | null {
  const n = counts?.admin?.settingsMisconfig ?? 0;
  return n > 0
    ? { count: n, color: 'red', label: `${n} required membership setting${n === 1 ? '' : 's'} not configured` }
    : null;
}

/** Orange pill on the Outreach tab while a bulk email send sits unfinished; the panel offers Resume. */
export function outreachUnfinishedBadge(counts: TodoCounts | null): NavBadge | null {
  const o = counts?.outreach;
  return o ? { count: o.left, color: 'orange', label: `A bulk email send is unfinished: ${o.left} of ${o.total} left` } : null;
}

/**
 * Red pill for programs that have a price but no matching Shopify variant — paid
 * enrollment silently can't check out (parent can't pay; the participant stays
 * PENDING). Red (alert) — checkout is broken until synced. Shown on the Program
 * Ops "All Programs" tab, admin/board-gated (the count is absent from the payload
 * for everyone else). Returns null at 0 or off the admin surface.
 */
export function programsMisconfigBadge(counts: TodoCounts | null): NavBadge | null {
  const n = counts?.admin?.programsMisconfig ?? 0;
  return n > 0
    ? { count: n, color: 'red', label: `${n} program${n === 1 ? '' : 's'} with broken checkout` }
    : null;
}

/**
 * Background-check Review badges (0, 1, or 2), shared by the left-nav Membership
 * Ops item and the Review sub-tab so both stay in lockstep: green = applications
 * this reviewer can act on now; gray = ones they approved awaiting a second
 * reviewer. Each hides at 0.
 */
export function reviewBadges(counts: TodoCounts | null): NavBadge[] {
  const r = counts?.review;
  if (!r) return [];
  const out: NavBadge[] = [];
  if (r.canActOn > 0)
    out.push({ count: r.canActOn, color: 'treehouseGreen', label: `${r.canActOn} background check${r.canActOn === 1 ? '' : 's'} you can review now` });
  if (r.approvedAwaitingSecond > 0)
    out.push({ count: r.approvedAwaitingSecond, color: 'gray', label: `${r.approvedAwaitingSecond} you approved, awaiting a second reviewer` });
  return out;
}

/**
 * Applications tab badges (0, 1, or 2): red = open applications still missing a
 * signature or a cleared check, plus paid applications of denied households awaiting
 * a refund; gray = the rest of the open applications.
 */
export function applicationBadges(counts: TodoCounts | null): NavBadge[] {
  const admin = counts?.admin;
  if (!admin) return [];
  const incomplete = admin.applicationsIncomplete;
  const rest = admin.applicationsTotal - incomplete;
  const out: NavBadge[] = [];
  if (incomplete > 0)
    out.push({ count: incomplete, color: 'red', label: `${incomplete} application${plural(incomplete, '', 's')} missing a signature or background check` });
  const refund = refundOwedBadge(counts);
  if (refund) out.push(refund);
  if (rest > 0)
    out.push({ count: rest, color: 'gray', label: `${rest}${incomplete > 0 ? ' other' : ''} application${plural(rest, '', 's')}` });
  return foldBadges(out);
}

/** Red pill: paid applications of denied households with no refund recorded yet. */
function refundOwedBadge(counts: TodoCounts | null): NavBadge | null {
  const n = counts?.admin?.applicationsAwaitingRefund ?? 0;
  return n > 0
    ? { count: n, color: 'red', label: `${n} paid application${plural(n, ' of a denied household', 's of denied households')} awaiting a refund` }
    : null;
}

/**
 * Badges for a nav item (0, 1, or 2). Green = action the viewer must take, or
 * the viewer's own household; gray = live informational count (others'
 * occupancy, running programs). Attendance shows two: my household vs everyone
 * else currently in the building.
 */
export function navBadgeFor(href: string, counts: TodoCounts | null): NavBadge[] {
  if (!counts) return [];
  const green = (n: number, label: string): NavBadge[] =>
    n > 0 ? [{ count: n, color: 'treehouseGreen', label }] : [];
  const gray = (n: number, label: string): NavBadge[] =>
    n > 0 ? [{ count: n, color: 'gray', label }] : [];
  switch (href) {
    case '/my-household':
      return green(counts.member.household.length, `${counts.member.household.length} items need attention`);
    case '/my-activities': {
      // Green = program payments the household can pay now (actionable); gray =
      // payment plans sent to finance, awaiting finance approval (not actionable).
      const due = counts.member.programs.length;
      const finance = counts.member.programsAwaitingFinance;
      return [
        ...green(due, `${due} program payment${due === 1 ? '' : 's'} due`),
        ...gray(finance, `${finance} program payment${finance === 1 ? '' : 's'} awaiting finance approval`),
      ];
    }
    case '/programs-i-lead': {
      // Red conflicts first (left of green), then pending attendance the lead
      // must confirm — mirrors the Conflicts/Attendance subtab badges.
      const c = leadConflictCount(counts);
      const red = c > 0 ? [{ count: c, color: 'red', label: `${c} attendance ${c === 1 ? 'conflict' : 'conflicts'} to resolve` }] : [];
      const n = leadPendingCount(counts);
      return [...red, ...green(n, `${n} attendance ${n === 1 ? 'item' : 'items'} to confirm`)];
    }
    case '/attendance': {
      if (!counts.buildingReachable) return [];
      const mine = counts.buildingHousehold;
      const blue = (n: number, label: string): NavBadge[] =>
        n > 0 ? [{ count: n, color: 'blue', label }] : [];
      return [
        // Blue not green: informational (who's here), not an action to take.
        ...blue(mine, `${mine} from your household currently in the building`),
        ...gray(counts.building, `${counts.building} people currently in the building`),
      ];
    }
    case '/programs':
      return gray(counts.activePrograms, `${counts.activePrograms} active programs`);
    case '/program-ops': {
      // Red: priced programs missing their Shopify variant (broken paid checkout).
      // Mirrors the Programs section-tab pill; admin/board-gated (count absent otherwise).
      const b = programsMisconfigBadge(counts);
      return b ? [b] : [];
    }
    case '/membership-ops': {
      // The Review tab lives under this nav item, so its counts surface here
      // too. Everything collapses into at most ONE green + ONE gray so the nav
      // item never shows two same-color pills side by side. Green (actions you
      // can take): board's BLOCKED membership queue + background checks you can
      // review now. Gray (passive info): in-flight applications + reviews you
      // approved awaiting a second reviewer. reviewBadges is NOT spread here —
      // both its halves are folded in inline (its other caller, the Review tab,
      // still wants them separate).
      const membership = counts.admin ? counts.admin.membership : 0;
      const canActOn = counts.review?.canActOn ?? 0;
      const action = membership + canActOn;
      const actionLabel = `${membership} pending membership review${plural(membership, '', 's')}; ${canActOn} background check${plural(canActOn, '', 's')} you can review now`;

      const incomplete = counts.admin ? counts.admin.applicationsIncomplete : 0;
      const apps = counts.admin ? counts.admin.applicationsTotal - incomplete - membership : 0;
      const awaiting = counts.review?.approvedAwaitingSecond ?? 0;
      const info = apps + awaiting;
      const infoLabel = `${apps} in-flight application${plural(apps, '', 's')}; ${awaiting} you approved awaiting a second reviewer`;
      // Red (blocking): people whose email bounced/complained (the Manage
      // Memberships tab pill) plus the Applications tab's two red pills.
      const brokenEmails = counts.admin ? counts.admin.brokenEmails : 0;
      const refund = refundOwedBadge(counts);
      const redCount = brokenEmails + incomplete + (refund?.count ?? 0);
      const redParts = [
        brokenEmails > 0 ? `${brokenEmails} ${plural(brokenEmails, 'person', 'people')} with an undeliverable email` : '',
        incomplete > 0 ? `${incomplete} application${plural(incomplete, '', 's')} missing a signature or background check` : '',
        refund?.label ?? '',
      ].filter(Boolean);
      const red = redCount > 0
        ? [{ count: redCount, color: 'red', label: redParts.join('; ') }]
        : [];
      return [
        ...red,
        ...green(action, actionLabel),
        ...gray(info, infoLabel),
      ];
    }
    case '/membership-audit': {
      // Red: leadless households the board must fix (assign a lead) — blocking, so
      // it's an alert not a routine action. Gray: gaps the household must close —
      // missing emergency contacts plus accounts created at registration but never
      // claimed.
      const red = (n: number, label: string): NavBadge[] =>
        n > 0 ? [{ count: n, color: 'red', label }] : [];
      const grayTotal = counts.admin ? counts.admin.householdsMissingContact + counts.admin.unclaimedHouseholds : 0;
      return [
        ...red(counts.admin ? counts.admin.brokenHouseholds : 0, 'Leadless households needing a lead assigned'),
        ...gray(grayTotal, 'Households missing an emergency contact or with an unclaimed account'),
      ];
    }
    case '/finance-ops': {
      // Every green tab under this item (both payment-plan queues and the payment
      // problems) folds into one green pill, as /membership-ops collapses its counts.
      const plans = counts.finance ? counts.finance.paymentPlanPending + counts.finance.membershipPaymentPlanPending : 0;
      const problems = counts.admin ? counts.admin.openPaymentExceptions : 0;
      const label = [
        plans > 0 ? `${plans} pending payment-plan approval${plural(plans, '', 's')}` : '',
        problems > 0 ? `${problems} payment problem${plural(problems, '', 's')} to review` : '',
      ].filter(Boolean).join('; ');
      return green(plans + problems, label);
    }
    case '/safety':
      // Trusted-adult disclosures awaiting board review.
      return green(counts.admin ? counts.admin.trustedAdults : 0, 'Trusted-adult disclosures to review');
    case '/settings': {
      // Red: required Shopify-checkout settings still unset (variant ID, volunteer code).
      const b = settingsMisconfigBadge(counts);
      return b ? [b] : [];
    }
    case '/system-status': {
      // Red alert: things broken about the deployment itself — failing system-config
      // checks (env-var/deploy gaps, e.g. Zoho e-sign unconfigured), cron sweeps
      // that stopped running OR stopped working, and Problems list items stuck more
      // than a day or in a library that could not be read (the live integration rows
      // on System Status do not count). Distinct from the green/gray queue badges —
      // this is "infra broken," not "you have a task."
      // Admins + board only (the counts are absent from the payload for everyone else).
      //
      // ONE pill, not several: each part means "go look at System Status", they land on
      // the same page and the same audience fixes them, and a second red pill on the
      // same nav item would just be a second number pointing at the same link. The
      // label keeps them itemized so the pill is still specific. See lib/configHealth.ts,
      // lib/cronRuns.ts and countProblems in lib/problems.ts.
      const config = counts.configHealth?.openIssues ?? 0;
      // "unhealthy", not "not running": the count also covers a sweep that runs every
      // night and cannot finish its work. Which one it is, is a panel-level detail.
      const cron = counts.configHealth?.unhealthyCronJobs ?? 0;
      const problems = counts.configHealth?.stuckProblems ?? 0;
      const n = config + cron + problems;
      if (n === 0) return [];
      const parts = [
        ...(config > 0 ? [`${config} config ${config === 1 ? 'issue' : 'issues'}`] : []),
        ...(cron > 0 ? [`${cron} cron job${plural(cron, '', 's')} unhealthy`] : []),
        ...(problems > 0 ? [`${problems} problem${plural(problems, '', 's')} stuck over a day or unread`] : []),
      ];
      return [{ count: n, color: 'red', label: parts.join(', ') }];
    }
    // Other admin roll-ups have no badge here: every queue count belongs to another
    // nav item that already badges it, so a roll-up would just duplicate numbers.
    default:
      return [];
  }
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * Badge for a section *sub-tab*, off the same shared counts. Lives here beside
 * navBadgeFor so the tab number and the section-nav number are derived from one
 * file — a new admin badge is one edit, and nav vs tab can't silently slice
 * different fields for the same thing. Returns null when the tab
 * has nothing to show. Layouts own the <Badge> JSX (variant, active-tab color
 * pins); this owns only count + intent-color + label.
 *
 * NOT covered here: informational *total* counters that show even at 0 (e.g. the
 * Manage Memberships member-family total) — those have no section-nav twin to
 * diverge from, so they stay local to their layout.
 */
export function tabBadgeFor(href: string, counts: TodoCounts | null): NavBadge | null {
  const green = (n: number, label: string): NavBadge | null =>
    n > 0 ? { count: n, color: 'treehouseGreen', label } : null;
  // Finance Ops payment-plan tabs: finance's queue, one green pill per tab.
  const finance = counts?.finance;
  if (href === '/finance-ops/payment-plan') {
    return finance ? green(finance.paymentPlanPending, `${finance.paymentPlanPending} program payment-plan approval${plural(finance.paymentPlanPending, '', 's')}`) : null;
  }
  if (href === '/finance-ops/membership-payment-plan') {
    return finance ? green(finance.membershipPaymentPlanPending, `${finance.membershipPaymentPlanPending} membership payment-plan approval${plural(finance.membershipPaymentPlanPending, '', 's')}`) : null;
  }
  const admin = counts?.admin;
  if (!admin) return null;
  const gray = (n: number, label: string): NavBadge | null =>
    n > 0 ? { count: n, color: 'gray', label } : null;
  switch (href) {
    case '/settings/membership':
      return settingsMisconfigBadge(counts);
    // Applications: the red pill when any application is missing a signature or
    // check or awaits a refund, else the gray total. The tab itself shows both (applicationBadges).
    case '/membership-ops/applications':
      return applicationBadges(counts)[0] ?? null;
    // Manage Memberships (households). Red, blocking: members whose email Resend
    // reported undeliverable (bounce/complaint) — the board fixes the address on
    // this page. Same count as the /membership-ops section-nav red pill.
    case '/membership-ops/households':
      return admin.brokenEmails > 0
        ? { count: admin.brokenEmails, color: 'red', label: `${admin.brokenEmails} ${plural(admin.brokenEmails, 'person', 'people')} with an undeliverable email` }
        : null;
    // Membership Audit — mirrors the /membership-audit section badge: broken is
    // red (board must assign a lead — blocking), the other two gray (household's own gaps).
    case '/membership-audit/emergency-contacts':
      return gray(admin.householdsMissingContact, `${admin.householdsMissingContact} household${plural(admin.householdsMissingContact, '', 's')} missing an emergency contact`);
    case '/membership-audit/broken':
      return admin.brokenHouseholds > 0
        ? { count: admin.brokenHouseholds, color: 'red', label: `${admin.brokenHouseholds} household${plural(admin.brokenHouseholds, '', 's')} without a lead` }
        : null;
    case '/membership-audit/unclaimed':
      return gray(admin.unclaimedHouseholds, `${admin.unclaimedHouseholds} unclaimed account household${plural(admin.unclaimedHouseholds, '', 's')}`);
    case '/finance-ops/payments':
      return green(admin.openPaymentExceptions, `${admin.openPaymentExceptions} payment problem${plural(admin.openPaymentExceptions, '', 's')} to review`);
    // Safety — same count as the /safety section badge.
    case '/safety/trusted-adults':
      return green(admin.trustedAdults, `${admin.trustedAdults} trusted-adult disclosure${plural(admin.trustedAdults, '', 's')} to review`);
    default:
      return null;
  }
}
