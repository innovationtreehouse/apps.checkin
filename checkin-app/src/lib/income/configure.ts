/**
 * Wire the income library into checkin, called once at server boot from
 * instrumentation.ts. Binding touches no database and no network: every port
 * reads lazily inside a request (or the daily cron).
 *
 * - auth/org: the host kit's principal and lazy Org-registry accessor, so every
 *   library stamps the same person and org ids.
 * - mirror: the s-read Shopify mirror, bound only where it is wired. Unbound,
 *   a run answers "unbound" instead of reading an empty mirror and reopening
 *   every settled payout as drift. Its items add the app's unsold program and
 *   membership items, so finance can decide on them before the first sale.
 * - deposits: QuickBooks deposit reads through checkin's one guarded client,
 *   bound only where QBO_REALM_ID is set. While the guard keeps QuickBooks off,
 *   every read throws, so a run fails and writes nothing.
 * - posting: deposit creation through a client built here by checkin's guarded
 *   builder, bound where QBO_REALM_ID is set and the guard admits the company.
 *   A row whose roles the books map leaves unset is skipped. Unbound, the drain
 *   and the orphan sweep answer "unbound".
 *   Shopify creation stays gated until INCOME_MIRROR_NEWEST_WINS is "true".
 * - owners: checkin's budget-owner buckets.
 * - booksMap: finance's books map (role -> QuickBooks account, bucket -> Class),
 *   which income resolves every deposit's accounts and Classes through. A source
 *   whose bank role it leaves unset is not matched.
 * - quickBooksAccounts: the app's copy of QuickBooks' accounts, read when
 *   finance saves an item's account so a wrong account type is refused.
 * - classes: the active QuickBooks Classes, read live at posting, bound only
 *   where QBO_REALM_ID is set.
 * - savedClasses: the active Classes in the app's copy of QuickBooks' list,
 *   read when finance assigns an item to a bucket.
 * - alerts: each goes to the finance alert address through the email outbox, where
 *   a failed send is a stuck item. A drain that stops at a cap alerts, so the
 *   payouts it left waiting reach a person. A bucket that becomes unusable alerts
 *   once, and again each run until the alert is written, so the payouts it holds
 *   reach a person. An
 *   orphan sweep that cannot read every new deposit alerts.
 */
import {
  BANK_ROLE,
  SHOPIFY_LINE_ROLES,
  configureIncome,
  mirrorPayoutStatus,
  mirrorSource,
  roleAccounts,
  toQbDeposit,
  type MirrorBalanceTxn,
  type IncomeAlerts,
  type IncomePosting,
  type MirrorPayout,
  type PayoutMirror,
  type QbClassSource,
  type QbDepositSource,
} from "@checkin/income";
import { getOrg, getPrincipal } from "@/lib/components/host";
import { booksMap, budgetOwners, quickBooksAccounts, savedClasses } from "@/lib/components/ports";
import {
  incomeItemsSeen,
  incomeOrderLines,
  incomeOrderSubtotals,
  incomePaidPayoutsSince,
  incomePayout,
  incomePayoutTransactions,
  isConfigured as mirrorConfigured,
  type IncomeMirrorPayoutRow,
} from "@/lib/shopifyRead/client";
import { buildQuickBooks, getQuickBooks } from "@/lib/quickbooks/client";
import { config } from "@/lib/config";
import { BOOKS_MAP_ROLE_LABELS } from "@/lib/finance/booksMapLabels";
import { BOOKS_MAP_ROLES } from "@checkin/quickbooks";
import { reportTo } from "@/lib/finishRun";

function toPayout(row: IncomeMirrorPayoutRow): MirrorPayout | null {
  const source = mirrorSource(row.source);
  if (!source) return null;
  return { ...row, status: mirrorPayoutStatus(row.status), source };
}

const payoutMirror: PayoutMirror = {
  async paidPayoutsSince(from) {
    return (await incomePaidPayoutsSince(from)).flatMap((r) => toPayout(r) ?? []);
  },
  async payout(gid) {
    const row = await incomePayout(gid);
    return row ? toPayout(row) : null;
  },
  async transactions(payoutGid) {
    return (await incomePayoutTransactions(payoutGid)).flatMap((r): MirrorBalanceTxn[] => {
      const source = mirrorSource(r.source);
      return source ? [{ ...r, source }] : [];
    });
  },
  async orderLines(orderGids) {
    return (await incomeOrderLines(orderGids)).map((l) => ({ ...l, title: l.title ?? "" }));
  },
  orderSubtotals: incomeOrderSubtotals,
  async itemsSeen() {
    const { withAppItems } = await import("./appItems");
    return withAppItems(await incomeItemsSeen());
  },
};

const alerts: IncomeAlerts = {
  async postCapReached({ cap, created, remaining }) {
    const { emailListDecision } = await import("@/lib/emailOutbox");
    await emailListDecision("finance", "finance.incomePostCap", {
      created: String(created),
      limit: cap === "count" ? "number of deposits" : "dollar total",
      remaining: String(remaining),
      actionLink: `${config.baseUrl()}/income/reconciliation`,
    });
  },
  async bucketUnusable({ budgetOwnerId, bucketName, issue, itemCount }) {
    const { postToList } = await import("@/lib/emailOutbox");
    await postToList("finance", "finance.incomeBucketUnusable", {
      bucketName: bucketName ?? `#${budgetOwnerId}`,
      issue,
      itemCount: String(itemCount),
      actionLink: `${config.baseUrl()}/income/items`,
    });
    return true;
  },
  async sweepIncomplete({ since }) {
    const { emailListDecision } = await import("@/lib/emailOutbox");
    await emailListDecision("finance", "finance.incomeSweepIncomplete", {
      since: since.toISOString().slice(0, 10),
      actionLink: `${config.baseUrl()}/income/reconciliation`,
    });
  },
};


function depositSource(): QbDepositSource | undefined {
  if (!process.env.QBO_REALM_ID) return undefined;
  return {
    async depositsBetween(from, to) {
      const qb = await getQuickBooks();
      if (!qb) throw new Error("QuickBooks is off");
      return (await qb.depositsBetween(from, to)).map(toQbDeposit);
    },
  };
}

function classSource(): QbClassSource | undefined {
  if (!process.env.QBO_REALM_ID) return undefined;
  return {
    async activeClassIds() {
      const qb = await getQuickBooks();
      if (!qb) throw new Error("QuickBooks is off");
      return (await qb.classes()).filter((c) => c.Active !== false).map((c) => c.Id);
    },
  };
}

/** What Shopify income posting lacks, in plain words; empty when it can post. Roles resolve as the drain resolves them. */
export async function incomePostingMissing(): Promise<string[]> {
  const accounts = await roleAccounts();
  const unpicked = [BANK_ROLE.shopify, ...Object.values(SHOPIFY_LINE_ROLES)].filter((r) => !accounts[r]);
  return [
    ...(process.env.QBO_REALM_ID ? [] : ["QuickBooks company (QBO_REALM_ID)"]),
    ...(mirrorConfigured() ? [] : ["Shopify mirror"]),
    ...(process.env.INCOME_MIRROR_NEWEST_WINS === "true" ? [] : ["the switch INCOME_MIRROR_NEWEST_WINS=true"]),
    ...(unpicked.length ? [`no account picked for: ${unpicked.map((r) => BOOKS_MAP_ROLE_LABELS[r]).join(", ")}`] : []),
  ];
}

/** What booking Benevity deposits lacks, in plain words; empty when income can book them. Every Benevity role must be picked. */
export async function benevityPostingMissing(): Promise<string[]> {
  const accounts = await roleAccounts();
  const unpicked = BOOKS_MAP_ROLES.filter((r) => r.startsWith("BENEVITY_") && !accounts[r]);
  return [
    ...(process.env.QBO_REALM_ID ? [] : ["QuickBooks company (QBO_REALM_ID)"]),
    ...(unpicked.length ? [`no account picked for: ${unpicked.map((r) => BOOKS_MAP_ROLE_LABELS[r]).join(", ")}`] : []),
  ];
}

function posting(): IncomePosting | undefined {
  if (!process.env.QBO_REALM_ID) return undefined;
  const client = buildQuickBooks();
  if (!client) return undefined;
  return { client, mirrorNewestWins: process.env.INCOME_MIRROR_NEWEST_WINS === "true" };
}

export function configureRuntime(): void {
  configureIncome({
    onFailure: reportTo("income"),
    auth: { getPrincipal },
    org: getOrg,
    mirror: mirrorConfigured() ? payoutMirror : undefined,
    deposits: depositSource(),
    posting: posting(),
    owners: budgetOwners,
    booksMap,
    quickBooksAccounts,
    classes: classSource(),
    savedClasses,
    alerts,
    orgDay,
  });
}

/** The YYYY-MM-DD day `at` falls on in the org's display time zone. */
async function orgDay(at: Date): Promise<string> {
  const [{ calendarDayIn }, { resolveDisplayTimezone }] = await Promise.all([import("@/lib/time"), import("@/lib/appSettings")]);
  return calendarDayIn(at, await resolveDisplayTimezone()).toISOString().slice(0, 10);
}
