"use client";
import { ExpenseHoldStatus } from "../generated/prisma/enums";
import { useState } from "react";
import { Badge, Button, Group, Paper, Select, Table, Text } from "@mantine/core";
import { type CurrencyCode, formatCents } from "@checkin/money";
import { formatGtinDisplay } from "@checkin/gtin";
import { LINE_ACCOUNT_TYPES } from "@checkin/quickbooks/accountTypes";
import { InactivePickWarning, QuickBooksListsRefresh } from "@checkin/component-ui";
import { send, useLoad } from "./api";
import NonInventoryBadge from "./NonInventoryBadge";

export interface HeldLine {
  id: number;
  description: string;
  totalPriceCents: number;
  manualQbAccount?: string | null;
  nonInventory?: boolean;
  isCapital?: boolean;
}
export interface Hold {
  id: number;
  lineItemId: number;
  reason: string;
  matchedRows: string;
  status: string;
}
interface QbAccount {
  id: number;
  name: string;
  qbAccount: string;
}
/** One account from QuickBooks' live list, as the host's books-map route returns it. */
interface LiveAccount {
  id: string;
  name: string;
  accountType: string;
  active: boolean;
}
interface LookupContext {
  category: string | null;
  subcategory: string | null;
  partNumber: string | null;
}
interface MatchedRule {
  id: number;
  category: string;
  subcategory: string;
  partNumber: string;
  qbAccount: string;
}

export const HOLD_REASON_WORDS: Record<string, string> = {
  NO_MATCH: "No account rule matches",
  MULTIPLE_MATCHES: "Several account rules match",
  NO_PART_NUMBER: "No Part ID; pick an account",
  NON_INVENTORY: "Not stock; pick an account",
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const textOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

function parseRows(matchedRows: string): unknown[] {
  try {
    const rows: unknown = JSON.parse(matchedRows);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** The category, subcategory and part number a no-match line was looked up by. */
export function lookupContextOf(matchedRows: string): LookupContext | null {
  const ctx = parseRows(matchedRows).map((r) => (isRecord(r) ? r._lookupContext : undefined)).find(isRecord);
  if (!ctx) return null;
  return { category: textOrNull(ctx.category), subcategory: textOrNull(ctx.subcategory), partNumber: textOrNull(ctx.partNumber) };
}

/** The account rules a several-match line matched. */
export function matchedRulesOf(matchedRows: string): MatchedRule[] {
  return parseRows(matchedRows).flatMap((r) =>
    isRecord(r) && typeof r.id === "number" && typeof r.qbAccount === "string"
      ? [{ id: r.id, category: String(r.category), subcategory: String(r.subcategory), partNumber: String(r.partNumber), qbAccount: r.qbAccount }]
      : [],
  );
}

/**
 * Lines the QuickBooks processor could not give an account. FINANCE sets one per line, or fixes an
 * account rule, and resubmits; the resubmit re-runs the mapping and holds again any line still
 * unresolved. A refused resubmit may still have moved the expense, so `onRefused` rereads it.
 */
export default function AccountHoldsPanel({ expenseId, holds, lines, currency, isFinance, onChanged, onRefused }: {
  expenseId: string;
  holds: Hold[];
  lines: HeldLine[];
  currency: CurrencyCode;
  isFinance: boolean;
  onChanged: () => void;
  onRefused: () => void;
}) {
  const pending = holds.filter((h) => h.status === ExpenseHoldStatus.PENDING);
  const accounts = useLoad<QbAccount[]>(pending.length > 0 ? "/qb-accounts" : null);
  const live = useLoad<LiveAccount[]>(isFinance && pending.length > 0 ? "/api/books-map/quickbooks-accounts" : null);
  const [picked, setPicked] = useState<Record<number, string | null>>({});
  if (pending.length === 0) return null;

  const base = `/expense-holds/${encodeURIComponent(expenseId)}`;
  const lineOf = new Map(lines.map((l) => [l.id, l]));
  const accountName = new Map((accounts.data ?? []).map((a) => [a.qbAccount, a.name]));
  const accountLabel = (code: string) => (accountName.has(code) ? `${accountName.get(code)} (${code})` : code);
  const typeOf = new Map((live.data ?? []).filter((a) => a.active).map((a) => [a.id, a.accountType]));
  /** A capital line books to a Fixed Asset account; any other line to an expense type. */
  const optionsFor = (capital: boolean) => {
    const allowed: readonly string[] = capital ? LINE_ACCOUNT_TYPES.donatedCapital : LINE_ACCOUNT_TYPES.donatedGoods;
    return (accounts.data ?? []).filter((a) => allowed.includes(typeOf.get(a.qbAccount) ?? "")).map((a) => ({ value: a.qbAccount, label: `${a.name} (${a.qbAccount})` }));
  };
  const withoutAccount = pending.filter((h) => !lineOf.get(h.lineItemId)?.manualQbAccount).length;
  const accountsError = accounts.error ?? live.error;

  return (
    <Paper withBorder p="sm">
      <Group justify="space-between" mb="xs">
        <Text fw={600}>Account holds</Text>
        {isFinance && (
          <Group gap="xs">
            <QuickBooksListsRefresh />
            {withoutAccount > 0 && (
              <Text size="xs" c="dimmed">
                {withoutAccount === 1
                  ? "1 held line has no account yet. Resubmit re-reads the catalog, checks the account rules again, and holds it if it still matches none."
                  : `${withoutAccount} held lines have no account yet. Resubmit re-reads the catalog, checks the account rules again, and holds each one that still matches none.`}
              </Text>
            )}
            <Button
              size="xs"
              onClick={async () => { if (await send(`${base}/resubmit`, "POST", {}, "Resubmitted")) onChanged(); else onRefused(); }}
            >Resubmit</Button>
          </Group>
        )}
      </Group>
      {accountsError && <Text size="xs" c="red" mb="xs">Couldn&apos;t read the QuickBooks accounts: {accountsError}</Text>}
      <Table>
        <Table.Tbody>
          {pending.map((h) => {
            const line = lineOf.get(h.lineItemId);
            const ctx = h.reason === "NO_MATCH" ? lookupContextOf(h.matchedRows) : null;
            const rules = h.reason === "MULTIPLE_MATCHES" ? matchedRulesOf(h.matchedRows) : [];
            return (
              <Table.Tr key={h.id}>
                <Table.Td>
                  {line?.description ?? `Line #${h.lineItemId}`}{line?.nonInventory && <NonInventoryBadge />}
                </Table.Td>
                <Table.Td>{formatCents(line?.totalPriceCents ?? 0, currency)}</Table.Td>
                <Table.Td>
                  <Badge variant="light" color="orange">{HOLD_REASON_WORDS[h.reason] ?? h.reason}</Badge>
                  {ctx && (
                    <Text size="xs" c="dimmed" mt={4}>
                      Looked up by category {ctx.category ?? "—"}, subcategory {ctx.subcategory ?? "—"}, Part ID {ctx.partNumber ? formatGtinDisplay(ctx.partNumber) : "—"}
                    </Text>
                  )}
                  {rules.map((r) => (
                    <Text key={r.id} size="xs" c="dimmed" mt={4}>
                      Rule {r.category} / {r.subcategory} / {formatGtinDisplay(r.partNumber)} → {accountLabel(r.qbAccount)}
                    </Text>
                  ))}
                </Table.Td>
                <Table.Td>
                  {isFinance ? (
                    <Group gap="xs">
                      <Select
                        size="xs"
                        aria-label="QuickBooks account"
                        data={optionsFor(line?.isCapital ?? false)}
                        value={picked[h.id] ?? line?.manualQbAccount ?? null}
                        onChange={(v) => setPicked({ ...picked, [h.id]: v })}
                        placeholder="QB account"
                      />
                      <Button
                        size="xs"
                        variant="light"
                        disabled={!picked[h.id]}
                        onClick={async () => {
                          if (await send(`${base}/line-items/${h.lineItemId}/account`, "PUT", { qbAccount: picked[h.id] }, "Account set")) onChanged();
                        }}
                      >Set account</Button>
                      {!picked[h.id] && <InactivePickWarning saved={line?.manualQbAccount} options={live.data} advice="Pick an active one." />}
                    </Group>
                  ) : (line?.manualQbAccount ? accountLabel(line.manualQbAccount) : "—")}
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </Paper>
  );
}
