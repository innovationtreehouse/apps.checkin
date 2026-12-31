/**
 * Money is signed integer cents everywhere. Parsing/rounding is delegated to the
 * shared @checkin/money library so this service rounds identically to the rest of
 * the monorepo — important for the later cross-DB reconciliation with income-app.
 */
import { asCents, type Cents, dollarsToCents, type NotCents } from "@checkin/money";

/** Signed integer cents from a Shopify money amount; 0 for null/blank, throws on garbage. */
export function toCents<T extends string | number | null | undefined>(amount: NotCents<T>): Cents {
  const dollars: string | number | null | undefined = amount;
  if (dollars === null || dollars === undefined || dollars === "") return asCents(0);
  return dollarsToCents(dollars);
}

/** Extract signed cents from a Shopify MoneyV2 shape. */
export function moneyV2ToCents<T extends string | number | null | undefined>(money: { amount?: NotCents<T> } | null | undefined): Cents {
  const dollars: string | number | null | undefined = money?.amount;
  return toCents(dollars ?? 0);
}
