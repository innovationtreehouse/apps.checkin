/**
 * Wire the bulk-donation library into checkin, called once at
 * server boot from instrumentation.ts. It shares the host kit's principal and
 * lazy Org-registry accessor, and binds the owner directory to checkin's
 * BudgetOwner table, read per call. The no-receipt in-kind path's crossings are
 * bound in-process: the catalog lookup to the catalog's reads and the
 * inventory load to local-inventory's apply. The in-kind receipt callees
 * are bound by their callers (workflow-mapping and receipt). Income
 * books and matches every Benevity deposit: where QBO_REALM_ID is set, donation
 * hands each completed disbursement to income's intake ports. The in-kind drain books through checkin's one guarded client and reads
 * its accounts and Classes from the books map, bound wherever QBO_REALM_ID is set. The in-kind
 * accept step reads roles and bucket approvers through the expense library's
 * sign-off directory, households and surnames through donorSurname, and its
 * large-value warning through the expense library's capital review line threshold.
 * An accepted gift meets the expense library's capital thresholds, takes its capital review
 * through the expense library's review module on its own lines, and has its capital lines' assets
 * minted by the expense library's register; each gift line's account comes from the expense
 * library's account rules. Boot stays DB-free.
 */
import { IN_KIND_ROLES, configureBulkDonation, inKindAccountsReady } from "@checkin/bulk-donation";
import type { DonorLetterMail, IncomeDeposits, InKindAccounts, InKindCapital, InKindDirectory, InKindQbPosting } from "@checkin/bulk-donation";
import { CapitalReviewSchema, SetDepreciationCycleSchema, designate, setPeriod } from "@checkin/expense";
import { getOrg, getPrincipal } from "@/lib/components/host";
import { booksMap, budgetOwners, quickBooks, quickBooksAccounts } from "@/lib/components/ports";
import { catalogReader } from "@/lib/catalog/reader";
import { createLocalInventoryApply } from "@/lib/bulkDonation/inventoryApply";
import { householdMembersOf, householdsSharingSurname } from "@/lib/bulkDonation/donorSurname";
import { signoff } from "@/lib/expense/configure";
import { config } from "@/lib/config";
import { BOOKS_MAP_ROLE_LABELS } from "@/lib/finance/booksMapLabels";
import { reportTo } from "@/lib/finishRun";

/** Loaded on first use so binding at boot stays DB-free. */
const donorLetters: DonorLetterMail = {
  async post(letter, key) {
    return (await import("@/lib/inKindDonorLetter")).donorLetterMail.post(letter, key);
  },
  async held() {
    return (await import("@/lib/inKindDonorLetter")).donorLetterMail.held();
  },
  async states(keys) {
    return (await import("@/lib/inKindDonorLetter")).donorLetterMail.states(keys);
  },
};

/** What handing Benevity deposits to income lacks, in plain words; empty when it binds. Income's books map holds the bank. */
export function donationPostingMissing(): string[] {
  return process.env.QBO_REALM_ID ? [] : ["QuickBooks company (QBO_REALM_ID)"];
}

/** Income's intake ports, loaded on first use so binding at boot stays DB-free; bound where QBO_REALM_ID is set. */
const incomeDeposits: IncomeDeposits = {
  prod: config.isProd(),
  async expectDeposit(orgId, disbursementId, expected) {
    return (await import("@checkin/income")).expectDeposit(orgId, "benevity", disbursementId, expected);
  },
  async depositStatus(orgId, disbursementIds) {
    return (await import("@checkin/income")).depositStatus(orgId, "benevity", disbursementIds);
  },
  async handOverFailing(failures) {
    const { postToList } = await import("@/lib/emailOutbox");
    try {
      await postToList("finance", "finance.donationDepositHandOver", {
        batches: failures.map((f) => `${f.disbursementId}: ${f.reason}`).join("; "),
        actionLink: `${config.baseUrl()}/donations/events`,
      });
      return true;
    } catch (err) {
      console.error("[bulk-donation] deposit hand-over alert could not be written:", err);
      return false;
    }
  },
};

/** What gift-of-goods posting lacks, in plain words; empty when the drain would run. Reads the books map as each run does. */
export async function inKindPostingMissing(): Promise<string[]> {
  const accounts = await (await import("@/lib/finance/booksMap")).booksMap.accounts();
  const unpicked = IN_KIND_ROLES.filter((r) => !accounts[r]);
  return [
    ...(process.env.QBO_REALM_ID ? [] : ["QuickBooks company (QBO_REALM_ID)"]),
    ...(unpicked.length ? [`no account picked for: ${unpicked.map((r) => BOOKS_MAP_ROLE_LABELS[r]).join(", ")}`] : []),
    ...(unpicked.length === 0 && !inKindAccountsReady(accounts) ? [`a ${BOOKS_MAP_ROLE_LABELS.INKIND_CLEARING} that no other lane books to`] : []),
  ];
}

/** Loaded on first use; the books map is read per run. */
function inKindQbPosting(): InKindQbPosting | undefined {
  if (!process.env.QBO_REALM_ID) return undefined;
  return {
    client: quickBooks,
    booksMap,
    async sweepIncomplete({ since }) {
      const { postToList } = await import("@/lib/emailOutbox");
      await postToList("finance", "finance.inKindSweepIncomplete", {
        since: since.toISOString().slice(0, 10),
        actionLink: `${config.baseUrl()}/donations/in-kind`,
      });
    },
  };
}

const inKind: InKindDirectory = {
  financeHolders: signoff.financeHolders,
  boardMembers: signoff.boardMembers,
  async householdsOf(personIds) {
    const { default: prisma } = await import("@/lib/prisma");
    return householdMembersOf(prisma, personIds);
  },
  async householdsSharingSurname(checks) {
    const { default: prisma } = await import("@/lib/prisma");
    return householdsSharingSurname(prisma, checks);
  },
  bucketsApprovedBy: signoff.bucketsApprovedBy,
  async largeValueCents() {
    const { getExpenseSettings } = await import("@checkin/expense");
    return (await getExpenseSettings((await getOrg()).id)).capitalLineItemThresholdCents ?? 0;
  },
};

const capital: InKindCapital = {
  async reviewNeeded(orgId, gift) {
    return (await import("@checkin/expense")).giftCapitalReviewNeeded(orgId, gift);
  },
  review: { designationInput: CapitalReviewSchema, periodInput: SetDepreciationCycleSchema, designate, setPeriod },
  async register(orgId, line) {
    return (await import("@checkin/expense")).registerGiftLineAssets(orgId, line);
  },
};

const partAccounts: InKindAccounts = {
  async resolve(orgId, parts) {
    return (await import("@checkin/expense")).resolveDonatedPartAccounts(orgId, parts);
  },
};

export function configureRuntime(): void {
  configureBulkDonation({
    onFailure: reportTo("bulk-donation"),
    auth: { getPrincipal },
    org: getOrg,
    owners: budgetOwners,
    catalog: { search: catalogReader.searchItems, getItem: catalogReader.getItem },
    inventory: createLocalInventoryApply(getOrg),
    inKindQb: inKindQbPosting(),
    deposits: donationPostingMissing().length ? undefined : incomeDeposits,
    inKind,
    capital,
    quickBooksAccounts,
    partAccounts,
    donorLetters,
  });
}
