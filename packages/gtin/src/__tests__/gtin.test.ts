import { describe, expect, it } from "vitest";
import {
  buildGtin13,
  buildProvisionalGtin13,
  calculateChecksum,
  formatGtinDisplay,
  formatProvisionalDisplay,
  isProvisionalGtin13,
  isValidGtin13,
  parseGtinInput,
  parseProvisionalSequence,
} from "../index";

describe("isValidGtin13", () => {
  it("accepts 13 digits with the right check digit", () => {
    expect(isValidGtin13("4006381333931")).toBe(true);
    expect(isValidGtin13(buildGtin13("A", 1, 1))).toBe(true);
  });

  it("rejects a wrong check digit", () => {
    expect(isValidGtin13("4006381333932")).toBe(false);
  });

  it("rejects anything that is not exactly 13 digits", () => {
    for (const value of ["", "400638133393", "40063813339310", "400638133393X", " 4006381333931", "4006381333931\n"]) {
      expect(isValidGtin13(value)).toBe(false);
    }
  });
});

describe("calculateChecksum", () => {
  it("calculateChecksum_returns_correct_digit_for_known_input", () => {
    expect(calculateChecksum("400638133393")).toBe(1);
  });

  it("calculateChecksum_returns_0_when_remainder_is_0", () => {
    expect(calculateChecksum("000000000000")).toBe(0);
  });

  it("calculateChecksum_is_consistent_with_buildGtin13_output", () => {
    for (const [letter, sub, seq] of [["A", 1, 1], ["M", 50, 500], ["Z", 99, 9998]] as const) {
      const gtin = buildGtin13(letter, sub, seq);
      expect(calculateChecksum(gtin.slice(0, 12))).toBe(parseInt(gtin[12], 10));
    }
  });

  it("calculateChecksum_throws_on_a_non_digit", () => {
    for (const value of ["40063813339X", "4006381-3393", " 40063813339", "4006381333.3"]) {
      expect(() => calculateChecksum(value)).toThrow("exactly 12 digits");
    }
  });

  it("calculateChecksum_throws_unless_exactly_12_characters", () => {
    for (const value of ["", "40063813339", "4006381333931"]) {
      expect(() => calculateChecksum(value)).toThrow("exactly 12 digits");
    }
  });
});

describe("buildGtin13", () => {
  it("buildGtin13_encodes_A_category_sub1_seq1_to_expected_string", () => {
    const partial = "020001010001";
    expect(buildGtin13("A", 1, 1)).toBe(partial + calculateChecksum(partial));
  });

  it("buildGtin13_encodes_Z_category_sub99_seq9998_to_expected_string", () => {
    const partial = "020099269998";
    expect(buildGtin13("Z", 99, 9998)).toBe(partial + calculateChecksum(partial));
  });

  it("buildGtin13_produces_13_digit_string", () => {
    expect(buildGtin13("B", 5, 42)).toHaveLength(13);
  });

  it("buildGtin13_produced_gtin13_passes_checksum_verification", () => {
    const gtin = buildGtin13("C", 3, 7);
    expect(calculateChecksum(gtin.slice(0, 12))).toBe(parseInt(gtin[12], 10));
  });

  it("buildGtin13_accepts_lowercase_letter", () => {
    expect(buildGtin13("a", 1, 1)).toBe(buildGtin13("A", 1, 1));
  });
});

describe("buildProvisionalGtin13", () => {
  it("buildProvisionalGtin13_encodes_sequence_1_correctly", () => {
    const partial = "020000270001";
    expect(buildProvisionalGtin13(1)).toBe(partial + calculateChecksum(partial));
  });

  it("buildProvisionalGtin13_encodes_sequence_999999_correctly", () => {
    const partial = "020099279999";
    expect(buildProvisionalGtin13(999999)).toBe(partial + calculateChecksum(partial));
  });

  it("buildProvisionalGtin13_produces_13_digit_string", () => {
    expect(buildProvisionalGtin13(42)).toHaveLength(13);
  });

  it("buildProvisionalGtin13_produced_gtin13_passes_checksum_verification", () => {
    const gtin = buildProvisionalGtin13(100);
    expect(calculateChecksum(gtin.slice(0, 12))).toBe(parseInt(gtin[12], 10));
  });
});

describe("isProvisionalGtin13", () => {
  it("returns_true_for_provisional_gtin", () => {
    expect(isProvisionalGtin13(buildProvisionalGtin13(1))).toBe(true);
  });

  it("returns_false_for_catalog_gtin", () => {
    expect(isProvisionalGtin13(buildGtin13("A", 1, 1))).toBe(false);
  });

  it("returns_false_for_empty_string", () => {
    expect(isProvisionalGtin13("")).toBe(false);
  });

  it("returns_false_for_string_shorter_than_8_chars", () => {
    expect(isProvisionalGtin13("0200")).toBe(false);
  });

  it("returns_true_for_all_valid_provisional_sequences", () => {
    for (const seq of [1, 100, 9999, 999999]) {
      expect(isProvisionalGtin13(buildProvisionalGtin13(seq))).toBe(true);
    }
  });
});

describe("parseProvisionalSequence", () => {
  it("recovers_sequence_from_provisional_gtin", () => {
    const seq = 12345;
    expect(parseProvisionalSequence(buildProvisionalGtin13(seq))).toBe(seq);
  });

  it("returns_null_for_non_provisional_gtin", () => {
    expect(parseProvisionalSequence(buildGtin13("A", 1, 1))).toBeNull();
  });

  it("returns_NaN_for_non_digits_with_the_provisional_prefix", () => {
    expect(parseProvisionalSequence("0200ab27cdef0")).toBeNaN();
  });
});

describe("formatProvisionalDisplay", () => {
  it("formats_sequence_1_as_P000001", () => {
    expect(formatProvisionalDisplay(buildProvisionalGtin13(1))).toBe("P000001");
  });

  it("formats_max_sequence_as_P999999", () => {
    expect(formatProvisionalDisplay(buildProvisionalGtin13(999999))).toBe("P999999");
  });

  it("throws_for_non_provisional_gtin13", () => {
    expect(() => formatProvisionalDisplay(buildGtin13("A", 1, 1))).toThrow();
  });
});

describe("formatGtinDisplay", () => {
  it("formats_provisional_as_P_plus_6_digit_sequence", () => {
    expect(formatGtinDisplay(buildProvisionalGtin13(1))).toBe("P000001");
    expect(formatGtinDisplay(buildProvisionalGtin13(999999))).toBe("P999999");
  });

  it("formats_standard_0200_gtin_as_subcategory_letter_sequence", () => {
    // subcategory=03, catPos=12 → letter=L, sequence=0001 → "03L0001"
    const STANDARD = "0200031200015";
    expect(formatGtinDisplay(STANDARD)).toBe("03L0001");
  });

  it("returns_raw_gtin_for_non_0200_codes", () => {
    expect(formatGtinDisplay("5901234123457")).toBe("5901234123457");
    expect(formatGtinDisplay("4006381333931")).toBe("4006381333931");
  });

  it("returns_input_that_is_not_13_digits_unchanged", () => {
    for (const value of ["", "*", "B", "0200", "0200abc000000"]) expect(formatGtinDisplay(value)).toBe(value);
  });

  it("returns_a_0200_gtin_with_no_category_letter_unchanged", () => {
    expect(formatGtinDisplay("0200010000018")).toBe("0200010000018");
    expect(formatGtinDisplay("0200019900016")).toBe("0200019900016");
  });
});

describe("parseGtinInput", () => {
  it("round-trips the display form of all three kinds", () => {
    for (const gtin of [buildProvisionalGtin13(123), buildGtin13("B", 3, 42), buildGtin13("Z", 99, 9999), "4006381333931"]) {
      expect(parseGtinInput(formatGtinDisplay(gtin))).toBe(gtin);
    }
  });

  it("reads the documented short forms", () => {
    expect(parseGtinInput("P000123")).toBe(buildProvisionalGtin13(123));
    expect(parseGtinInput("03B0042")).toBe(buildGtin13("B", 3, 42));
  });

  it("trims and ignores the case of the letter", () => {
    expect(parseGtinInput("  p000123\n")).toBe(buildProvisionalGtin13(123));
    expect(parseGtinInput(" 03b0042 ")).toBe(buildGtin13("B", 3, 42));
  });

  it("rejects 13 digits with a wrong check digit", () => {
    expect(parseGtinInput("4006381333932")).toBeNull();
  });

  it("rejects a character that is not a letter A-Z", () => {
    for (const text of ["03@0042", "03[0042", "03\u00c90042", "0300042"]) {
      expect(parseGtinInput(text)).toBeNull();
    }
  });

  it("rejects junk and near misses", () => {
    for (const text of ["", "   ", "hammer", "P00012", "P0001234", "Q000123", "3B0042", "03B00421", "400638133393", "40063813339310", "03 B0042"]) {
      expect(parseGtinInput(text)).toBeNull();
    }
  });
});
