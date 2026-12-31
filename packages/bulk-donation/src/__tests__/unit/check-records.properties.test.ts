import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkRecords, type BenevityCsvResult, type Located } from "../../lib/csv-parser";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 2_000 };

const FEES = ["causeSupportFeeCents", "merchantFeeCents", "checkFeeCents"] as const;
const AMOUNTS = ["donationAmountCents", "matchAmountCents", ...FEES] as const;
type Amount = (typeof AMOUNTS)[number];

type LayoutName = "flat" | "report";

interface Layout {
  preamble: string[][];
  /** Three leading columns, then one per entry of `amounts`, in the same order. */
  header: string[];
  leadingCells: (id: string) => string[];
  amounts: readonly Amount[];
}

const LAYOUTS: Record<LayoutName, Layout> = {
  flat: {
    preamble: [],
    header: ["Company Name", "Disbursement Date", "Transaction ID", "Donation Amount", "Match Amount", "Cause Support Fee", "Merchant Fee", "Check Fee"],
    leadingCells: (id) => ["Example Co", "2026-04-16", id],
    amounts: AMOUNTS,
  },
  report: {
    preamble: [["Donations Report", ""], ["Period Ending", "Thu 16 Apr 2026 0:00:00"]],
    header: ["Company", "Currency", "Transaction ID", "Total Donation to be Acknowledged", "Match Amount", "Cause Support Fee", "Merchant Fee"],
    leadingCells: (id) => ["Example Co", "USD", id],
    amounts: AMOUNTS.filter((amount) => amount !== "checkFeeCents"),
  },
};

interface Damage {
  kind: "missing cell" | "extra cell" | "not a number";
  /** Which cell, or which amount for "not a number"; wraps around. */
  at: number;
  text: string;
}

interface GiftRow {
  /** Empty for a row that isn't a gift. */
  id: string;
  cents: Record<Amount, number>;
  damage: Damage | null;
}

/** The amounts each footer line gives, in cents; null is a line, or a Totals cell, that isn't there. */
interface Footers {
  totals: Record<Amount, number | null> | null;
  checkFee: number | null;
  net: number | null;
}

interface BenevityFile {
  layout: LayoutName;
  giftRows: GiftRow[];
  footers: Footers;
}

const giftsOf = (giftRows: GiftRow[]) => giftRows.filter(({ id }) => id !== "");
const sumOf = (giftRows: GiftRow[], amount: Amount) => giftsOf(giftRows).reduce((sum, { cents }) => sum + cents[amount], 0);
const netOf = (giftRows: GiftRow[]) =>
  FEES.reduce((net, fee) => net - sumOf(giftRows, fee), sumOf(giftRows, "donationAmountCents") + sumOf(giftRows, "matchAmountCents"));

const decimalText = (cents: number): string => {
  const size = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(size / 100)}.${String(size % 100).padStart(2, "0")}`;
};

const located = (records: string[][]): Located[] => records.map((record, i) => ({ record, info: { lines: i + 1 } }));

function giftCells(layout: Layout, { id, cents, damage }: GiftRow): string[] {
  const leading = layout.leadingCells(id);
  const cells = [...leading, ...layout.amounts.map((amount) => decimalText(cents[amount]))];
  if (damage === null) return cells;
  if (damage.kind === "not a number") {
    const target = leading.length + (damage.at % layout.amounts.length);
    return cells.map((cell, i) => (i === target ? damage.text : cell));
  }
  const at = damage.at % cells.length;
  return damage.kind === "missing cell" ? cells.filter((_, i) => i !== at) : [...cells.slice(0, at), damage.text, ...cells.slice(at)];
}

function recordsOf({ layout: name, giftRows, footers: { totals, checkFee, net } }: BenevityFile): Located[] {
  const layout = LAYOUTS[name];
  const records = [...layout.preamble, layout.header, ...giftRows.map((row) => giftCells(layout, row))];
  if (totals !== null) {
    const cells = layout.amounts.map((amount) => {
      const given = totals[amount];
      return given === null ? "" : decimalText(given);
    });
    records.push(["Totals", "", "", ...cells]);
  }
  if (checkFee !== null) records.push(["Check Fee", decimalText(checkFee)]);
  if (net !== null) records.push(["Net Total Payment", decimalText(net)]);
  return located(records);
}

const giftCents: fc.Arbitrary<number> = fc.integer({ min: -5_000, max: 200_000 });
// Negative fees are rare per fee, so files with and without one are both common.
const feeCents: fc.Arbitrary<number> = fc.oneof(
  { weight: 20, arbitrary: fc.integer({ min: 0, max: 500 }) },
  { weight: 1, arbitrary: fc.integer({ min: -500, max: -1 }) },
);

const damage: fc.Arbitrary<Damage> = fc.record({
  kind: fc.constantFrom<Damage["kind"]>("missing cell", "extra cell", "not a number"),
  at: fc.nat({ max: 50 }),
  text: fc.constantFrom("x", "N/A", "-", "$5.00", "12,34", "1.2.3", "1e3"),
});

const giftRowFor = (layout: LayoutName): fc.Arbitrary<Omit<GiftRow, "id"> & { hasId: boolean }> =>
  fc.record({
    hasId: fc.oneof({ weight: 8, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
    cents: fc.record({
      donationAmountCents: giftCents,
      matchAmountCents: giftCents,
      causeSupportFeeCents: feeCents,
      merchantFeeCents: feeCents,
      // The report has no Check Fee column, so its gifts carry none.
      checkFeeCents: layout === "report" ? fc.constant(0) : feeCents,
    }),
    damage: fc.oneof({ weight: 12, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: damage }),
  });

// Mostly the true amount, sometimes a cent or more off.
const near = (trueCents: number): fc.Arbitrary<number> =>
  fc
    .oneof(
      { weight: 12, arbitrary: fc.constant(0) },
      { weight: 1, arbitrary: fc.constantFrom(-1, 1) },
      { weight: 1, arbitrary: fc.integer({ min: -5_000, max: 5_000 }) },
    )
    .map((off) => trueCents + off);

const footersFor = (giftRows: GiftRow[]): fc.Arbitrary<Footers> => {
  const totalCell = (amount: Amount): fc.Arbitrary<number | null> => fc.option(near(sumOf(giftRows, amount)), { nil: null });
  return fc.record({
    totals: fc.option(
      fc.record({
        donationAmountCents: totalCell("donationAmountCents"),
        matchAmountCents: totalCell("matchAmountCents"),
        causeSupportFeeCents: totalCell("causeSupportFeeCents"),
        merchantFeeCents: totalCell("merchantFeeCents"),
        checkFeeCents: totalCell("checkFeeCents"),
      }),
      { nil: null, freq: 2 },
    ),
    checkFee: fc.option(near(0), { nil: null, freq: 2 }),
    net: fc.option(near(netOf(giftRows)), { nil: null, freq: 2 }),
  });
};

const benevityFile: fc.Arbitrary<BenevityFile> = fc.constantFrom<LayoutName>("flat", "report").chain((layout) =>
  fc
    .array(giftRowFor(layout), { maxLength: 5 })
    .map((rows) => rows.map(({ hasId, ...row }, i): GiftRow => ({ ...row, id: hasId ? `T${i + 1}` : "" })))
    .chain((giftRows) => fc.record({ layout: fc.constant(layout), giftRows: fc.constant(giftRows), footers: footersFor(giftRows) })),
);

const anyCell: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(
    ...LAYOUTS.flat.header, ...LAYOUTS.report.header,
    "Totals", "Net Total Payment", "Period Ending", "2026-04-16", "2026-02-30", "USD", "T1", "", "0.00", "-1.00", "1,500.00", "9".repeat(400),
  ),
  fc.string(),
);
const anyRecord: fc.Arbitrary<string[]> = fc.array(anyCell, { minLength: 1, maxLength: 9 });
/** Records in no particular order or shape, usually with a header among them. */
const jumbledRecords: fc.Arbitrary<Located[]> = fc
  .tuple(
    fc.array(anyRecord, { maxLength: 3 }),
    fc.oneof(fc.constantFrom(LAYOUTS.flat.header, LAYOUTS.report.header), anyRecord),
    fc.array(anyRecord, { maxLength: 5 }),
  )
  .map(([before, header, after]) => located([...before, header, ...after]));

const anyRecords: fc.Arbitrary<Located[]> = fc.oneof(benevityFile.map(recordsOf), jumbledRecords);

const checkEveryFile = (check: (file: BenevityFile, result: BenevityCsvResult) => void) =>
  fc.assert(
    fc.property(benevityFile, (file) => check(file, checkRecords(recordsOf(file)))),
    RUNS,
  );

const hasNegativeFee = (giftRows: GiftRow[]) => giftsOf(giftRows).some(({ cents }) => FEES.some((fee) => cents[fee] < 0));

const REFUSALS: [name: string, wording: string][] = [
  ["wrong cell count", "cells, but the header has"],
  ["not a number", "not a number"],
  ["check fee footer", "is a disbursement-level fee"],
  ["negative fee without a net line", "the fee is negative"],
  ["Totals off", "gifts add up to"],
  ["Net Total Payment off", "the gifts net to"],
];

/** What a file exercises, named for the test that checks every outcome is reached. */
function outcomesOf(file: BenevityFile): string[] {
  const { layout, giftRows, footers } = file;
  const result = checkRecords(recordsOf(file));
  // An issue with no name here is returned as it is, which fails the comparison and shows it.
  if (!result.ok) return result.issues.map((issue) => REFUSALS.find(([, wording]) => issue.includes(wording))?.[0] ?? issue);
  if (giftsOf(giftRows).length === 0) return ["accepted with no gifts"];
  const reached = [`accepted ${layout}`];
  if (footers.totals !== null) reached.push(`accepted ${layout} with Totals`);
  if (footers.net !== null) reached.push(`accepted ${layout} with Net Total Payment`);
  if (hasNegativeFee(giftRows)) reached.push(`accepted ${layout} with a negative fee`);
  if (giftsOf(giftRows).length < giftRows.length) reached.push("row with no Transaction ID skipped");
  return reached;
}

describe("checkRecords, for any Benevity file", () => {
  it("accepts a Totals line only when every amount it gives is the sum over the gifts", async () => {
    await checkEveryFile(({ layout, giftRows, footers: { totals } }, result) => {
      if (!result.ok || totals === null) return;
      for (const amount of LAYOUTS[layout].amounts) {
        if (totals[amount] !== null) expect(totals[amount]).toBe(sumOf(giftRows, amount));
      }
    });
  });

  it("accepts a Net Total Payment line only when it is gifts plus matches less every fee", async () => {
    await checkEveryFile(({ giftRows, footers: { net } }, result) => {
      if (result.ok && net !== null) expect(net).toBe(netOf(giftRows));
    });
  });

  it("never accepts a negative fee without a Net Total Payment line", async () => {
    await checkEveryFile(({ giftRows, footers: { net } }, result) => {
      if (result.ok && net === null) expect(hasNegativeFee(giftRows)).toBe(false);
    });
  });

  it("returns one gift per row with a Transaction ID, in file order, with the file's ids and amounts", async () => {
    await checkEveryFile(({ giftRows }, result) => {
      if (!result.ok) return;
      const returned = result.rows.map((row) => [row.transactionId, ...AMOUNTS.map((amount) => row[amount])]);
      expect(returned).toEqual(giftsOf(giftRows).map(({ id, cents }) => [id, ...AMOUNTS.map((amount) => cents[amount])]));
    });
  });

  it("always refuses a gift row with a missing or extra cell, or an amount that isn't a number", async () => {
    await checkEveryFile(({ giftRows }, result) => {
      if (giftsOf(giftRows).some((row) => row.damage !== null)) expect(result.ok).toBe(false);
    });
  });

  it("always gives at least one problem when it refuses, whatever the records", async () => {
    await fc.assert(
      fc.property(anyRecords, (records) => {
        const result = checkRecords(records);
        if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
      }),
      RUNS,
    );
  });

  it("never throws, whatever the records", async () => {
    await fc.assert(
      fc.property(anyRecords, (records) => {
        expect(() => checkRecords(records)).not.toThrow();
      }),
      RUNS,
    );
  });

  it("is tried on files that reach every outcome", async () => {
    const outcomes = (await fc.sample(benevityFile, RUNS)).flatMap(outcomesOf);
    expect(new Set(outcomes)).toEqual(
      new Set([
        "accepted flat",
        "accepted flat with Totals",
        "accepted flat with Net Total Payment",
        "accepted flat with a negative fee",
        "accepted report",
        "accepted report with Totals",
        "accepted report with Net Total Payment",
        "accepted report with a negative fee",
        "accepted with no gifts",
        "row with no Transaction ID skipped",
        ...REFUSALS.map(([name]) => name),
      ]),
    );
  });
});
