/**
 * Money is represented everywhere as INTEGER MINOR UNITS (cents).
 * Never use floats for money. All conversion and arithmetic goes through here.
 *
 * Display convention: money stays integer cents from DB → API → client and is
 * converted to a string exactly ONCE, at the render call, via `formatCents`.
 * There is no dollars-in display formatter — that was the source of the cents/100×
 * bug class (a boundary inventing a dollar-named field and forgetting the ÷100).
 */

declare const centsBrand: unique symbol;

/** An amount in whole cents. A plain number at runtime; only this file makes one. A unit price is not one: it can hold a fraction of a cent. */
export type Cents = number & { readonly [centsBrand]: true };

/** `T` unless it is `Cents`. A converter from dollars takes this, so passing it cents is a type error. */
export type NotCents<T> = T extends Cents ? never : T;

/** A number already in whole cents, as `Cents`. Throws unless it is a safe integer. */
export function asCents(n: number): Cents {
  if (!Number.isSafeInteger(n)) throw new Error(`Cents must be a safe integer, got ${n}`);
  return n as Cents;
}

declare const currencyCodeBrand: unique symbol;

/** A currency code of three capital letters. A plain string at runtime; only this file makes one. */
export type CurrencyCode = string & { readonly [currencyCodeBrand]: true };

/** The form of an ISO 4217 code; money formatting throws on anything that is not three letters. */
export const CURRENCY_CODE = /^[A-Z]{3}$/;
/** The currency of an amount that names none. */
export const DEFAULT_CURRENCY = "USD" as CurrencyCode;

/** A code trimmed and in capitals, with a blank or missing one read as US dollars. Null when it is not three letters. */
export function currencyCode(value: string | null | undefined): CurrencyCode | null {
  const code = value?.trim().toUpperCase() || DEFAULT_CURRENCY;
  return CURRENCY_CODE.test(code) ? (code as CurrencyCode) : null;
}

/** `currencyCode`, for a code read from a table. Throws the RangeError money formatting gives for a malformed code. */
export function asCurrencyCode(value: string | null | undefined): CurrencyCode {
  const code = currencyCode(value);
  if (code === null) throw new RangeError(`Invalid currency code : ${value}`);
  return code;
}

// Plain decimal text only: Number() would also take "0x10", "1e3" and "+5". Needs a digit, so blank ≠ $0.00.
const PLAIN_DECIMAL = /^\s*-?(\d+\.?\d*|\.\d+)\s*$/;

/**
 * Single parse contract for both entry points: plain decimal text (optional leading minus,
 * surrounding whitespace) parsed with Number(); everything else is invalid.
 * Returns integer cents, or NaN for invalid input — callers decide throw vs. null.
 *
 * Rounding: Math.round(n * 100) rounds a float product, so "1.005" → 100 (because
 * 1.005 * 100 === 100.4999…). toFixed(4) collapses that ~1e-13 representation error
 * before the final round, giving 101. Robust across the cent-safe integer range; no
 * big-decimal library needed.
 * ponytail: toFixed(4) round; swap to big-decimal only if a real amount exceeds the
 * cent-safe range (> ~MAX_SAFE_INTEGER/100 dollars) and breaks it — none found.
 */
function parseDollarsToCents(value: string | number): number {
  if (typeof value === "string" && !PLAIN_DECIMAL.test(value)) return NaN;
  const n = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(n)) return NaN;
  // Rounds the magnitude, so a half cent goes away from zero for a refund as for a charge.
  const cents = Math.round(Number((Math.abs(n) * 100).toFixed(4)));
  return n < 0 ? -cents || 0 : cents;
}

/** Parse a dollar string/number (e.g. "123.45", 123.45) into integer cents. Throws on blank/NaN/Infinity. */
export function dollarsToCents<T extends string | number>(value: NotCents<T>): Cents {
  const dollars: string | number = value;
  const cents = parseDollarsToCents(dollars);
  if (Number.isNaN(cents)) throw new Error(`Invalid monetary value: ${dollars}`);
  return cents as Cents;
}

/** Parse a dollar string into integer cents. Returns null for empty/missing/invalid input. */
export function dollarsToCentsOrNull(value: string | undefined): Cents | null {
  if (value === undefined) return null;
  const cents = parseDollarsToCents(value);
  return Number.isNaN(cents) ? null : (cents as Cents);
}

/** Integer cents as a dollar number for an external API's wire format (e.g. QuickBooks); never for display. Throws unless `cents` is a safe integer. */
export function centsToDollars(cents: number): number {
  if (!Number.isSafeInteger(cents)) throw new Error(`Cents must be a safe integer, got ${cents}`);
  return cents / 100;
}

/** Integer cents as a plain decimal string for a wire format that wants "12.50"; never for display. */
export function centsToDecimalString(cents: number): string {
  return centsToDollars(cents).toFixed(2);
}

/** Sum integer-cent amounts. Inputs must already be integer cents. The sum is `Cents` only when every input is. */
export function sumCents(...amounts: Cents[]): Cents;
export function sumCents(...amounts: number[]): number;
export function sumCents(...amounts: number[]): number {
  return amounts.reduce((acc, n) => acc + n, 0);
}

/**
 * Split `totalCents` across parts in proportion to `weights`, in whole cents that sum to
 * `totalCents` exactly. Each part takes the floor of its exact share; the leftover cents go one
 * each to the largest fractional remainders, a tie to the larger weight, then the earlier part.
 * Either sign works for the total and the weights. Weights that sum to zero (all-zero
 * included) split the total equally; a caller that must refuse that case checks before calling.
 * Arithmetic is BigInt so shares stay exact past the safe-integer product range.
 * Throws unless the total and every weight are safe integers, and unless the total is zero when
 * there are no parts.
 */
export function allocateCents(totalCents: number, weights: readonly number[]): Cents[] {
  for (const n of [totalCents, ...weights]) {
    if (!Number.isSafeInteger(n)) throw new Error(`Allocation amounts must be safe integers, got ${n}`);
  }
  if (weights.length === 0) {
    if (totalCents !== 0) throw new Error(`Cannot allocate ${totalCents} cents across no parts`);
    return [];
  }
  const zero = BigInt(0);
  const one = BigInt(1);
  const sum = weights.reduce((s, w) => s + BigInt(w), zero);
  const ws = sum === zero ? weights.map(() => one) : weights.map(BigInt);
  // A positive denominator keeps BigInt division a floor and remainders in [0, denom).
  const denom = sum === zero ? BigInt(weights.length) : sum < zero ? -sum : sum;
  const total = sum < zero ? -BigInt(totalCents) : BigInt(totalCents);
  const shares = ws.map((w, i) => {
    const num = total * w;
    let floor = num / denom;
    if (num % denom !== zero && num < zero) floor -= one;
    return { i, floor, rem: num - floor * denom, w };
  });
  // Each floor drops less than one cent, so fewer than weights.length cents are left over.
  let leftover = Number(BigInt(totalCents) - shares.reduce((s, p) => s + p.floor, zero));
  const byFraction = [...shares].sort((a, b) =>
    a.rem !== b.rem ? (b.rem > a.rem ? 1 : -1) : a.w !== b.w ? (b.w > a.w ? 1 : -1) : a.i - b.i,
  );
  for (const p of byFraction) {
    if (leftover <= 0) break;
    p.floor += one;
    leftover -= 1;
  }
  return shares.map((p) => Number(p.floor) as Cents);
}

// Floating-point noise in quantity × unit price, not a real fraction of a cent.
const NOISE = 1e-6;

/**
 * How far a line's total may sit from quantity × unit price and still be that line: under a cent
 * per unit, and under a cent for a quantity below one. A store may round or truncate the unit
 * price (3 × $3.33 for $10.00 is 3 × $3.333…; $4.99 may be $4.989) or the line total
 * (0.37 × $4.99 is 184.63¢, printed $1.84 or $1.85).
 */
function lineRoundingAllowance(quantity: number): number {
  return Math.max(1, quantity);
}

/** Whether a line's total is quantity × unit price, rounded or truncated; a difference of the full allowance does not agree. */
export function lineRoundingAgrees(totalCents: number, quantity: number, unitPriceCents: number): boolean {
  return Math.abs(totalCents - quantity * unitPriceCents) < lineRoundingAllowance(quantity) - NOISE;
}

export interface MathLine {
  quantity: number;
  unitPriceCents: number;
}

export interface StoredLine extends MathLine {
  /** As printed, or quantity × unit price rounded where the receipt prints none. */
  totalPriceCents: number;
}

export interface ReceiptMath {
  /** Line totals + shipping + tax + tip + fee − discount, minus the receipt total, in cents. */
  differenceCents: number;
  /** Positions of lines whose total no rounding of quantity × unit price explains. */
  disagreeing: number[];
  /** Whether every line agrees and the lines add up to the receipt total exactly. */
  balanced: boolean;
}

/** A receipt's amounts beside its lines. */
export interface ReceiptCharges {
  shippingCents: number;
  taxCents: number;
  tipCents: number;
  /** A card surcharge, convenience or service fee. */
  feeCents: number;
  discountCents: number;
}

/** The check that a receipt's lines add up to its total, shared by the receipt pipeline and expense intake. */
export function receiptMath(lines: StoredLine[], charges: ReceiptCharges, receiptTotalCents: number): ReceiptMath {
  const disagreeing = lines.flatMap((l, i) => (lineRoundingAgrees(l.totalPriceCents, l.quantity, l.unitPriceCents) ? [] : [i]));
  const lineSum = lines.reduce((sum, l) => sum + l.totalPriceCents, 0);
  const differenceCents = lineSum + charges.shippingCents + charges.taxCents + charges.tipCents + charges.feeCents - charges.discountCents - receiptTotalCents;
  return { differenceCents, disagreeing, balanced: disagreeing.length === 0 && differenceCents === 0 };
}

/**
 * Canonical money display formatter. Input is INTEGER CENTS; output is a localized
 * currency string with thousands grouping and the currency's symbol, e.g.
 * `formatCents(1234567)` → "$12,345.67", `formatCents(1234567, asCurrencyCode("EUR"))` → "€12,345.67".
 * Returns "—" for null/undefined. This is the ONLY money display function in the fleet.
 */
export function formatCents(cents: number | null | undefined, currency: CurrencyCode = DEFAULT_CURRENCY): string {
  if (cents == null) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    // A page's currency arrives as unchecked JSON, so it can still be blank here.
    currency: currency || DEFAULT_CURRENCY,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    // Adding 0 turns -0 into 0, which Intl would print as "-$0.00".
  }).format(cents / 100 + 0);
}
