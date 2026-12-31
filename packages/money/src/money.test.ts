import { describe, it, expect } from "vitest";
import { asCents, asCurrencyCode, type Cents, centsToDecimalString, centsToDollars, type CurrencyCode, currencyCode, DEFAULT_CURRENCY, dollarsToCents, dollarsToCentsOrNull, type NotCents, sumCents, formatCents } from "./index";

describe("asCents", () => {
  it.each([0, -250, 12345])("takes %s unchanged", (n) => expect(asCents(n)).toBe(n));
  it.each([1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("refuses %s", (n) => {
    expect(() => asCents(n)).toThrow("safe integer");
  });
});

describe("Cents at compile time", () => {
  type Refused<T> = [T] extends [never] ? true : false;
  type IsCents<T> = [T] extends [Cents] ? true : false;

  it("is refused by the dollar converters, which take a plain number or a string", () => {
    const refused: [Refused<NotCents<Cents>>, Cents extends Parameters<typeof dollarsToCentsOrNull>[0] ? false : true] = [true, true];
    const taken: [Refused<NotCents<number>>, Refused<NotCents<string>>] = [false, false];
    expect(refused.every(Boolean) && !taken.some(Boolean)).toBe(true);

    type Takes<A extends string | number> = typeof dollarsToCents<A> extends (value: A) => Cents ? true : false;
    const takes: [Takes<Cents>, Takes<number>, Takes<string>] = [false, true, true];
    expect(takes).toEqual([false, true, true]);
  });

  it("comes from sumCents only when every input is Cents", () => {
    const whole = asCents(100);
    const plain: number = 200;
    const all = sumCents(whole, whole);
    const mixed = sumCents(whole, plain);
    const none = sumCents(plain, plain);
    const isCents: [IsCents<typeof all>, IsCents<typeof mixed>, IsCents<typeof none>] = [true, false, false];
    expect(isCents).toEqual([true, false, false]);
    expect([all, mixed, none]).toEqual([200, 300, 400]);
  });
});

describe("centsToDollars", () => {
  it("round-trips through dollarsToCents", () => {
    for (const c of [0, 1, 10, 1010, 12345, -5000, 99999999]) expect(dollarsToCents(centsToDollars(c))).toBe(c);
  });
  it("serializes without float noise", () => expect(JSON.stringify(centsToDollars(1010))).toBe("10.1"));
  it("throws on non-integer cents", () => {
    expect(() => centsToDollars(10.5)).toThrow("safe integer");
    expect(() => centsToDollars(NaN)).toThrow("safe integer");
  });
});

describe("dollarsToCents", () => {
  it("converts whole dollar string", () => expect(dollarsToCents("100")).toBe(10000));
  it("converts decimal dollar string", () => expect(dollarsToCents("123.45")).toBe(12345));
  it("converts number input", () => expect(dollarsToCents(99.99)).toBe(9999));
  it("converts zero", () => { expect(dollarsToCents("0")).toBe(0); expect(dollarsToCents(0)).toBe(0); });
  it("converts negative value", () => expect(dollarsToCents("-50.00")).toBe(-5000));
  it("absorbs float representation errors", () => {
    expect(dollarsToCents("10.10")).toBe(1010);
    expect(dollarsToCents(10.1)).toBe(1010);
  });
  it("handles large amounts without overflow", () => expect(dollarsToCents("999999.99")).toBe(99999999));
  it("converts string '0.00'", () => expect(dollarsToCents("0.00")).toBe(0));
  it("throws on empty string (blank ≠ $0.00)", () => expect(() => dollarsToCents("")).toThrow("Invalid monetary value"));
  it("throws on trailing garbage", () => expect(() => dollarsToCents("12.5x")).toThrow("Invalid monetary value"));
  it("throws on NaN string", () => expect(() => dollarsToCents("N/A")).toThrow("Invalid monetary value"));
  it("throws on Infinity", () => expect(() => dollarsToCents(Infinity)).toThrow("Invalid monetary value"));
  it("throws on NaN number", () => expect(() => dollarsToCents(NaN)).toThrow("Invalid monetary value"));
  it("rounds float-product half-cents up (1.005 → 101)", () => expect(dollarsToCents("1.005")).toBe(101));
  it("rounds a negative half-cent away from zero, as a positive one", () => {
    expect(dollarsToCents("-1.005")).toBe(-101);
    expect(dollarsToCents("-0.125")).toBe(-13);
    expect(dollarsToCents(-12.345)).toBe(-1235);
  });
  it("gives 0, not -0, for a negative amount under half a cent", () => expect(dollarsToCents("-0.001")).toBe(0));
  it("rounds 7.005 → 701", () => expect(dollarsToCents("7.005")).toBe(701));
  it("rounds 1.015 → 102", () => expect(dollarsToCents("1.015")).toBe(102));
});

describe("dollarsToCentsOrNull", () => {
  it("converts positive amount", () => expect(dollarsToCentsOrNull("1.00")).toBe(100));
  it("converts fractional amount", () => expect(dollarsToCentsOrNull("0.99")).toBe(99));
  it("converts negative amount", () => expect(dollarsToCentsOrNull("-3.00")).toBe(-300));
  it("converts zero to 0 (not null)", () => expect(dollarsToCentsOrNull("0")).toBe(0));
  it("converts large amount", () => expect(dollarsToCentsOrNull("999999.99")).toBe(99999999));
  it("returns null for empty string", () => expect(dollarsToCentsOrNull("")).toBeNull());
  it("returns null for whitespace", () => expect(dollarsToCentsOrNull("   ")).toBeNull());
  it("returns null for undefined", () => expect(dollarsToCentsOrNull(undefined)).toBeNull());
  it("returns null for non-numeric string", () => expect(dollarsToCentsOrNull("abc")).toBeNull());
  it("returns null for trailing garbage (Number(), not parseFloat)", () => expect(dollarsToCentsOrNull("12.5x")).toBeNull());
  it("rounds float-product half-cents up (1.005 → 101)", () => expect(dollarsToCentsOrNull("1.005")).toBe(101));
  it("rounds 7.005 → 701", () => expect(dollarsToCentsOrNull("7.005")).toBe(701));
  it("rounds 1.015 → 102", () => expect(dollarsToCentsOrNull("1.015")).toBe(102));
});

// Both entry points must agree on what is valid — they share one parse helper.
describe("parse convergence", () => {
  const invalid = ["", "   ", "12.5x", "abc", "N/A", "0x10", "1e3", "1E-2", "Infinity", "-Infinity", "+5", "-", ".", "1,000"];
  for (const v of invalid) {
    it(`both reject ${JSON.stringify(v)}`, () => {
      expect(() => dollarsToCents(v)).toThrow();
      expect(dollarsToCentsOrNull(v)).toBeNull();
    });
  }
  const valid = ["123.45", "-50.00", "0", "1.005", " 12.50 ", ".5", "5."];
  for (const v of valid) {
    it(`both accept ${JSON.stringify(v)} with equal cents`, () => {
      expect(dollarsToCents(v)).toBe(dollarsToCentsOrNull(v));
    });
  }
});

describe("sumCents", () => {
  it("sums two amounts", () => expect(sumCents(100, 200)).toBe(300));
  it("sums zero amounts", () => expect(sumCents(0, 0, 0)).toBe(0));
  it("sums single amount", () => expect(sumCents(500)).toBe(500));
  it("sums many amounts", () => expect(sumCents(10, 10, 10)).toBe(30));
  it("sums negative amounts", () => expect(sumCents(1000, -250)).toBe(750));
  it("returns 0 for no arguments", () => expect(sumCents()).toBe(0));
});

describe("formatCents", () => {
  it("formats whole dollars", () => expect(formatCents(10000)).toBe("$100.00"));
  it("formats cents", () => expect(formatCents(10050)).toBe("$100.50"));
  it("formats single cent", () => expect(formatCents(1)).toBe("$0.01"));
  it("formats zero", () => expect(formatCents(0)).toBe("$0.00"));
  it("formats negative value with leading minus", () => expect(formatCents(-5000)).toBe("-$50.00"));
  it("pads cents below 10 to two digits", () => expect(formatCents(509)).toBe("$5.09"));
  it("groups thousands", () => expect(formatCents(1234567)).toBe("$12,345.67"));
  it("groups large amounts", () => expect(formatCents(99999999)).toBe("$999,999.99"));
  it("formats a non-USD currency", () => expect(formatCents(1234567, asCurrencyCode("EUR"))).toBe("€12,345.67"));
  it("defaults to USD for empty currency", () => expect(formatCents(990, asCurrencyCode(""))).toBe("$9.90"));
  it("returns em-dash for null", () => expect(formatCents(null)).toBe("—"));
  it("returns em-dash for undefined", () => expect(formatCents(undefined)).toBe("—"));
});

describe("currencyCode and asCurrencyCode", () => {
  it.each([
    ["EUR", "EUR"],
    ["usd", "USD"],
    [" cad ", "CAD"],
    ["", "USD"],
    ["   ", "USD"],
    [null, "USD"],
    [undefined, "USD"],
  ])("read %j as %s", (value, code) => {
    expect(currencyCode(value)).toBe(code);
    expect(asCurrencyCode(value)).toBe(code);
  });

  it.each(["US", "USDD", "U$D", "U D", "123"])("refuse %j", (value) => {
    expect(currencyCode(value)).toBeNull();
    expect(() => asCurrencyCode(value)).toThrow(new RangeError(`Invalid currency code : ${value}`));
  });
});

describe("CurrencyCode at compile time", () => {
  it("is what formatCents takes, so a plain string is refused", () => {
    type Takes<T> = T extends Parameters<typeof formatCents>[1] ? true : false;
    const takes: [Takes<CurrencyCode>, Takes<undefined>, Takes<string>, Takes<"USD">] = [true, true, false, false];
    expect(takes).toEqual([true, true, false, false]);
    expect(formatCents(100, DEFAULT_CURRENCY)).toBe("$1.00");
  });
});

describe("centsToDecimalString", () => {
  it("gives two decimals with no symbol or grouping", () => {
    expect(centsToDecimalString(1250)).toBe("12.50");
    expect(centsToDecimalString(123456789)).toBe("1234567.89");
    expect(centsToDecimalString(0)).toBe("0.00");
    expect(centsToDecimalString(-5)).toBe("-0.05");
  });

  it("throws on a non-integer amount", () => {
    expect(() => centsToDecimalString(12.5)).toThrow("safe integer");
  });
});

describe("formatCents sign", () => {
  it("shows no sign on a negative zero, as a rounded tiny negative sum gives", () => {
    expect(formatCents(Math.round(-0.3))).toBe("$0.00");
    expect(formatCents(-1)).toBe("-$0.01");
  });
});
