import { ServiceError } from "@checkin/component-kit";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { expectedOf, parseExpected, type ExpectedDeposit } from "../../lib/intake";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 5000 };

interface RawLine {
  accountId?: string;
  role?: string;
  budgetOwnerId: number | null;
  amountCents: number;
  description?: string;
}

/** One of the values, each `good` one twelve times as often as each `bad` one. */
const mostly = <T>(good: T[], bad: T[]): fc.Arbitrary<T> => fc.constantFrom(...Array.from({ length: 12 }).flatMap(() => good), ...bad);

const line: fc.Arbitrary<RawLine> = fc
  .record({
    bookedTo: mostly<Pick<RawLine, "accountId" | "role">>(
      [{ accountId: "60" }, { accountId: "61" }, { role: "BENEVITY_FEES" }],
      [{ accountId: "60", role: "BENEVITY_FEES" }, { accountId: "Donations" }, { role: "SHOPIFY_BANK" }, {}],
    ),
    budgetOwnerId: mostly<number | null>([null, 7], [0, 1.5]),
    amountCents: mostly<number>([1000, 900, 250, 100, -100], [900.5]),
    description: fc.constantFrom<string | undefined>(undefined, "", "Gifts"),
  })
  .map(({ bookedTo, ...rest }) => ({ ...bookedTo, ...rest }));

const sumOf = (lines: { amountCents: number }[]) => lines.reduce((sum, l) => sum + l.amountCents, 0);

// The net starts from the lines' own sum, so most deposits add up.
const deposit: fc.Arbitrary<ExpectedDeposit> = fc
  .record({
    txnDate: mostly<string>(["2026-06-28"], ["28/06/2026", "2026-13-01"]),
    netOffBy: mostly<number>([0], [1, 100, -1, 0.5]),
    bankRole: mostly<string>(["BENEVITY_BANK", "SHOPIFY_BANK"], ["NOPE"]),
    lines: fc.array(line, { maxLength: 3 }),
    memo: fc.constantFrom<string | undefined>(undefined, "", "June"),
  })
  .map(({ netOffBy, ...rest }) => ({ ...rest, netCents: Math.trunc(sumOf(rest.lines)) + netOffBy }) as ExpectedDeposit);

type Reader = (raw: ExpectedDeposit) => ExpectedDeposit | null;
const readStored: Reader = (raw) => expectedOf({ expected: raw as never });

type Outcome = { returned: true; deposit: ExpectedDeposit | null } | { returned: false; error: unknown };
const outcomeOf = (read: Reader, raw: ExpectedDeposit): Outcome => {
  try {
    return { returned: true, deposit: read(raw) };
  } catch (error) {
    return { returned: false, error };
  }
};

const BAD_NET = "netCents must be a positive whole number";

const REACHED_BY_BOTH = [
  "returned",
  "returned with a negative line",
  "txnDate must be YYYY-MM-DD",
  BAD_NET,
  "refused with lines that cancel out",
  'bankRole "NOPE" is not a books-map role',
  "an expected deposit needs at least one line",
  "a line names an account or a role, not both",
  "line accountId must be a QuickBooks id (digits only)",
  'line role "SHOPIFY_BANK" is not a retired books-map role',
  "a line needs its QuickBooks account id",
  "line amountCents must be a whole number",
  "line budgetOwnerId must be a positive integer or null",
  "lines sum to N, netCents is N",
];

const readers: { name: string; read: Reader; reached: string[] }[] = [
  { name: "parseExpected", read: parseExpected, reached: REACHED_BY_BOTH },
  { name: "expectedOf", read: readStored, reached: [...REACHED_BY_BOTH, "returned with a retired role"] },
];

describe.each(readers)("$name, for any deposit", ({ read, reached }) => {
  it("returns only a deposit whose net is above zero and is the sum of its lines", async () => {
    await fc.assert(
      fc.property(deposit, (raw) => {
        const outcome = outcomeOf(read, raw);
        if (!outcome.returned) return;
        expect(outcome.deposit?.netCents).toBeGreaterThan(0);
        expect(sumOf(outcome.deposit?.lines ?? [])).toBe(outcome.deposit?.netCents);
      }),
      RUNS,
    );
  });

  it("gives the same deposit when it checks a returned one again", async () => {
    await fc.assert(
      fc.property(deposit, (raw) => {
        const outcome = outcomeOf(read, raw);
        if (!outcome.returned || !outcome.deposit) return;
        expect(read(outcome.deposit)).toStrictEqual(outcome.deposit);
      }),
      RUNS,
    );
  });

  it("refuses every other deposit with a 400 ServiceError", async () => {
    await fc.assert(
      fc.property(deposit, (raw) => {
        const outcome = outcomeOf(read, raw);
        if (outcome.returned) return;
        expect(outcome.error).toBeInstanceOf(ServiceError);
        expect(outcome.error).toMatchObject({ status: 400 });
      }),
      RUNS,
    );
  });

  it("is tried on deposits that reach every outcome", async () => {
    const outcomes = (await fc.sample(deposit, RUNS)).flatMap((raw) => {
      const outcome = outcomeOf(read, raw);
      if (!outcome.returned) {
        const message = outcome.error instanceof ServiceError ? outcome.error.message.replace(/-?\d+/g, "N") : String(outcome.error);
        const cancelsOut = raw.lines.length > 0 && sumOf(raw.lines) === 0 && raw.netCents === 0;
        return message === BAD_NET && cancelsOut ? [message, "refused with lines that cancel out"] : [message];
      }

      const lines = outcome.deposit?.lines ?? [];
      const labels = ["returned"];
      if (lines.some((l) => l.amountCents < 0)) labels.push("returned with a negative line");
      if (lines.some((l) => l.role !== undefined)) labels.push("returned with a retired role");
      return labels;
    });
    expect(new Set(outcomes)).toEqual(new Set(reached));
  });
});
