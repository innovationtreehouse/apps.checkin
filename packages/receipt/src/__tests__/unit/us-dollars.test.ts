import { expect, it } from "vitest";
import { receiptMath, type ReceiptCharges } from "@checkin/money";
import { inUsDollars } from "../../lib/usDollars";

const NONE: ReceiptCharges = { shippingCents: 0, taxCents: 0, tipCents: 0, feeCents: 0, discountCents: 0 };
const line = (quantity: number, totalPriceCents: number) => ({ quantity, totalPriceCents, unitPriceCents: Math.round(totalPriceCents / quantity) });
const printedTotal = (c: ReceiptCharges, lines: { totalPriceCents: number }[]) =>
  lines.reduce((sum, l) => sum + l.totalPriceCents, 0) + c.shippingCents + c.taxCents + c.tipCents + c.feeCents - c.discountCents;

const SHAPES: [string, ReceiptCharges, ReturnType<typeof line>[]][] = [
  ["one line", NONE, [line(2, 10_000)]],
  ["every charge and a discount", { shippingCents: 799, taxCents: 1234, tipCents: 300, feeCents: 55, discountCents: 1500 }, [line(3, 1000), line(1, 7777)]],
  ["quantities below one and part units", { ...NONE, taxCents: 13 }, [line(0.25, 333), line(0.001, 7), line(2.5, 1999)]],
  ["more lines than leftover cents", NONE, Array.from({ length: 40 }, () => line(1, 333))],
  ["a free line", { ...NONE, taxCents: 100 }, [line(1, 0), line(4, 1000)]],
  ["a discount that leaves 1 cent", { ...NONE, discountCents: 9_999 }, [line(1, 10_000)]],
  ["a yen receipt", { ...NONE, taxCents: 150_000 }, [line(7, 1_500_000)]],
];

it.each(SHAPES)("splits a dollar total over %s to the cent", (_shape, charges, lines) => {
  for (const total of [1, 2, 99, 10_840, 1_234_567]) {
    const dollars = inUsDollars(charges, lines, total);
    expect(receiptMath(dollars.lines, dollars.charges, total)).toMatchObject({ balanced: true, differenceCents: 0, disagreeing: [] });
    expect([...Object.values(dollars.charges), ...dollars.lines.map((l) => l.totalPriceCents)].every((c) => c >= 0)).toBe(true);
  }
});

it.each(SHAPES)("gives back the printed figures of %s at a rate of one", (_shape, charges, lines) => {
  const same = inUsDollars(charges, lines, printedTotal(charges, lines));
  expect(same.charges).toEqual(charges);
  expect(same.lines.map((l) => l.totalPriceCents)).toEqual(lines.map((l) => l.totalPriceCents));
});

it("splits in proportion and keeps the rest of each line", () => {
  expect(inUsDollars({ ...NONE, taxCents: 2000 }, [{ ...line(4, 8000), description: "Bolt" }], 10_840)).toEqual({
    charges: { ...NONE, taxCents: 2168 },
    lines: [{ quantity: 4, totalPriceCents: 8672, unitPriceCents: 2168, description: "Bolt" }],
  });
});

it("a receipt discounted to nothing is nothing in dollars", () => {
  const { charges, lines } = inUsDollars({ ...NONE, discountCents: 500 }, [line(1, 500)], 0);
  expect(charges).toEqual(NONE);
  expect(lines).toEqual([{ quantity: 1, totalPriceCents: 0, unitPriceCents: 0 }]);
});
