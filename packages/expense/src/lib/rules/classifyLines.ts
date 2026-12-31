import type { AccountMapping, ExpenseLineItem } from "../../db/schema";
import { matchingRules, type CatalogInfo } from "../account-rules";
import { HoldReason } from "../expense-rules";

type LineItemFields = {
  id: number;
  partNumber: string | null;
  manufacturer: string | null;
  description: string;
  isDelayed: boolean;
  isCapital: boolean;
  nonInventory: boolean;
  manualQbAccount: string | null;
  totalPriceCents: number;
};

export type ResolvedItem = LineItemFields & { account: string; category: string | null; subcategory: string | null };

export type ConflictItem = {
  lineItem: LineItemFields;
  reason: HoldReason;
  matchedRows: unknown[];
  category: string | null;
  subcategory: string | null;
};

/** A part-numbered inventory line resolves its account through the catalog; any other line takes finance's manual account. */
export function resolvesThroughCatalog(li: Pick<ExpenseLineItem, "partNumber" | "nonInventory">): boolean {
  return !!li.partNumber && !li.nonInventory;
}

/**
 * The QuickBooks account each line resolves to, or why it is held, both in line order. `info` and
 * `gtins` are the catalog inputs by line id. A line outside the catalog with no hand-set account is
 * held only when no other line conflicts. `matchedRows` is stored as JSON text, so its key order is fixed.
 */
export function classifyLines({ lines, rules, info, gtins, catalogNotConnected }: {
  lines: LineItemFields[];
  rules: AccountMapping[];
  info: ReadonlyMap<number, CatalogInfo>;
  gtins: ReadonlyMap<number, string | null>;
  catalogNotConnected: boolean;
}): { resolved: ResolvedItem[]; conflicts: ConflictItem[] } {
  const resolved: ResolvedItem[] = [];
  const conflicts: ConflictItem[] = [];

  for (const li of lines) {
    // An account finance set by hand on a held line wins over every rule, whatever the hold reason.
    if (li.manualQbAccount) {
      resolved.push({ ...li, account: li.manualQbAccount, category: null, subcategory: null });
      continue;
    }
    if (!resolvesThroughCatalog(li)) continue;

    const partNumber = gtins.get(li.id) ?? null;
    const { isDelayed, isCapital } = li;
    const lineInfo = info.get(li.id);
    if (!lineInfo) {
      const lookupContext = { partNumber, isDelayed, isCapital, ...(catalogNotConnected && { catalogNotConnected: true }) };
      conflicts.push({ lineItem: li, reason: HoldReason.NO_MATCH, matchedRows: [{ _lookupContext: lookupContext }], category: null, subcategory: null });
      continue;
    }

    const { category, subcategory } = lineInfo;
    const matches = matchingRules(rules, lineInfo, li);

    if (matches.length === 0) {
      const lookupContext = { category, subcategory, partNumber, isDelayed, isCapital };
      conflicts.push({ lineItem: li, reason: HoldReason.NO_MATCH, matchedRows: [{ _lookupContext: lookupContext }], category, subcategory });
    } else if (matches.length > 1) {
      conflicts.push({ lineItem: li, reason: HoldReason.MULTIPLE_MATCHES, matchedRows: matches, category, subcategory });
    } else {
      resolved.push({ ...li, account: matches[0].qbAccount, category, subcategory });
    }
  }

  if (conflicts.length === 0) {
    for (const li of lines) {
      if (resolvesThroughCatalog(li) || li.manualQbAccount) continue;
      const reason = li.nonInventory ? HoldReason.NON_INVENTORY : HoldReason.NO_PART_NUMBER;
      conflicts.push({ lineItem: li, reason, matchedRows: [], category: null, subcategory: null });
    }
  }

  return { resolved, conflicts };
}
