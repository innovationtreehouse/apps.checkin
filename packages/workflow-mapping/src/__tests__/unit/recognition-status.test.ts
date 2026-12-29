/** What the push, the inventory leg and the stock count answer for a line in each recognition status. */
import type { RecognitionStatus } from "@checkin/receipt-types";
import { describe, expect, it } from "vitest";
import { lineResolution, type LineResolution } from "../../lib/apply-receipt";
import { isInventoryLine } from "../../lib/legs";
import { isLineSettled, needsStockCount } from "../../lib/stock-count";

const PART = "0000000000017";
const PROVISIONAL = "0200000000015";

const PARTS = {
  none: { assignedGtin13: null, provisionalItemGtin13: null },
  assigned: { assignedGtin13: PART, provisionalItemGtin13: null },
  provisional: { assignedGtin13: null, provisionalItemGtin13: PROVISIONAL },
};

interface Answer {
  resolution: LineResolution | undefined;
  /** In the inventory leg. */
  inventory: boolean;
  settledWhole: boolean;
  /** Settled with a quantity × factor that isn't whole and no count chosen. */
  settledFraction: boolean;
}

const OPEN: Answer = { resolution: undefined, inventory: false, settledWhole: false, settledFraction: false };
const NO_PART: Answer = { resolution: undefined, inventory: false, settledWhole: true, settledFraction: true };
const NOT_INVENTORY: Answer = { resolution: { nonInventory: true }, inventory: false, settledWhole: true, settledFraction: true };

const ANSWERS: Record<RecognitionStatus, Record<keyof typeof PARTS, Answer>> = {
  unrecognized: { none: OPEN, assigned: OPEN, provisional: OPEN },
  recognized: {
    none: NO_PART,
    assigned: { resolution: { gtin13: PART }, inventory: true, settledWhole: true, settledFraction: false },
    provisional: NO_PART,
  },
  provisional: {
    none: NO_PART,
    assigned: NO_PART,
    provisional: {
      resolution: { gtin13: PROVISIONAL, isProvisional: true, provisionalName: "Shelf bracket" },
      inventory: true, settledWhole: true, settledFraction: false,
    },
  },
  non_inventory: { none: NOT_INVENTORY, assigned: NOT_INVENTORY, provisional: NOT_INVENTORY },
};

const STATUSES = Object.keys(ANSWERS) as RecognitionStatus[];
const CASES = STATUSES.flatMap((status) =>
  (Object.keys(PARTS) as (keyof typeof PARTS)[]).map((part) => ({ status, part, answer: ANSWERS[status][part] })));

describe("a line's recognition status", () => {
  it.each(CASES)("$status with part $part", ({ status, part, answer }) => {
    const line = { recognitionStatus: status, ...PARTS[part], proposedName: "Shelf bracket", conversionFactor: 1, stockCount: null };
    expect(lineResolution(line)).toEqual(answer.resolution);
    expect(isInventoryLine(line)).toBe(answer.inventory);
    expect(isLineSettled(line, 2)).toBe(answer.settledWhole);
    expect(isLineSettled(line, 2.5)).toBe(answer.settledFraction);
    expect(needsStockCount(line, 2)).toBe(false);
    expect(needsStockCount(line, 2.5)).toBe(answer.inventory);
  });

  it.each(STATUSES)("%s: a chosen count settles a quantity that isn't whole, unless the line is undecided", (status) => {
    const line = { recognitionStatus: status, assignedGtin13: PART, provisionalItemGtin13: PROVISIONAL, conversionFactor: 1, stockCount: 3 };
    expect(needsStockCount(line, 2.5)).toBe(false);
    expect(isLineSettled(line, 2.5)).toBe(status !== "unrecognized");
  });
});
