import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildGtin13,
  buildProvisionalGtin13,
  calculateChecksum,
  formatGtinDisplay,
  isProvisionalGtin13,
  isValidGtin13,
  parseGtinInput,
  parseProvisionalSequence,
} from "../index";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20261231, numRuns: 1000 };

const provisionalSequence = fc.integer({ min: 0, max: 999_999 });

const letter = fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ");
const subcategory = fc.integer({ min: 0, max: 99 });
const sequence = fc.integer({ min: 0, max: 9999 });

const mintedGtin = fc.oneof(
  provisionalSequence.map(buildProvisionalGtin13),
  fc.tuple(letter, subcategory, sequence).map((parts) => buildGtin13(...parts)),
);

const withCheckDigit = (partial12: string) => partial12 + calculateChecksum(partial12);
const validGtin = fc
  .array(fc.integer({ min: 0, max: 9 }), { minLength: 12, maxLength: 12 })
  .map((digits) => withCheckDigit(digits.join("")));

describe("buildProvisionalGtin13", () => {
  it("gives a valid provisional GTIN that parses back to its sequence", async () => {
    await fc.assert(
      fc.property(provisionalSequence, (seq) => {
        const gtin = buildProvisionalGtin13(seq);
        expect(isValidGtin13(gtin)).toBe(true);
        expect(isProvisionalGtin13(gtin)).toBe(true);
        expect(parseProvisionalSequence(gtin)).toBe(seq);
      }),
      { ...RUNS, examples: [[0], [999_999]] },
    );
  });
});

describe("buildGtin13", () => {
  it("gives a valid GTIN that is not provisional", async () => {
    await fc.assert(
      fc.property(letter, subcategory, sequence, (cat, sub, seq) => {
        const gtin = buildGtin13(cat, sub, seq);
        expect(isValidGtin13(gtin)).toBe(true);
        expect(isProvisionalGtin13(gtin)).toBe(false);
      }),
      { ...RUNS, examples: [["A", 0, 0], ["Z", 99, 9999]] },
    );
  });
});

describe("formatGtinDisplay", () => {
  it("gives a short ID that parseGtinInput turns back into the same GTIN", async () => {
    await fc.assert(
      fc.property(mintedGtin, (gtin) => {
        const shortId = formatGtinDisplay(gtin);
        expect(shortId).not.toBe(gtin);
        expect(parseGtinInput(shortId)).toBe(gtin);
      }),
      {
        ...RUNS,
        examples: [
          [buildProvisionalGtin13(0)],
          [buildProvisionalGtin13(999_999)],
          [buildGtin13("A", 0, 0)],
          [buildGtin13("Z", 99, 9999)],
        ],
      },
    );
  });
});

describe("isValidGtin13", () => {
  it("refuses a valid GTIN with any one digit changed", async () => {
    await fc.assert(
      fc.property(validGtin, fc.integer({ min: 0, max: 12 }), fc.integer({ min: 1, max: 9 }), (gtin, position, shift) => {
        const changedDigit = (Number(gtin[position]) + shift) % 10;
        const changed = gtin.slice(0, position) + changedDigit + gtin.slice(position + 1);
        expect(isValidGtin13(gtin)).toBe(true);
        expect(isValidGtin13(changed)).toBe(false);
      }),
      {
        ...RUNS,
        examples: [
          [withCheckDigit("000000000000"), 0, 1],
          [withCheckDigit("999999999999"), 12, 9],
        ],
      },
    );
  });
});
