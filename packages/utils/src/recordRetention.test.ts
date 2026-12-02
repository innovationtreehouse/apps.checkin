import { describe, it, expect } from "vitest";
import { parseFiscalYearEndMonth, recordRetentionCutoff, recordRetentionEnds } from "./recordRetention";

const JUNE = 6;
const DECEMBER = 12;

describe("parseFiscalYearEndMonth", () => {
  it("defaults to June when unset or blank", () => {
    expect(parseFiscalYearEndMonth(undefined)).toBe(JUNE);
    expect(parseFiscalYearEndMonth("")).toBe(JUNE);
    expect(parseFiscalYearEndMonth("  ")).toBe(JUNE);
  });

  it("reads a month from 1 to 12", () => {
    expect(parseFiscalYearEndMonth("1")).toBe(1);
    expect(parseFiscalYearEndMonth("12")).toBe(DECEMBER);
  });

  it.each(["0", "13", "6.5", "June", "-1"])("refuses %s", (raw) => {
    expect(() => parseFiscalYearEndMonth(raw)).toThrow(/FISCAL_YEAR_END_MONTH must be a whole number from 1 to 12/);
  });
});

describe("recordRetentionEnds", () => {
  it("with a June 30 year end, keeps a record through November 15, the given years after its Form 990 deadline", () => {
    expect(recordRetentionEnds("2025-07-01", 7, JUNE)).toEqual(new Date("2033-11-16T00:00:00Z"));
    expect(recordRetentionEnds("2026-06-30", 7, JUNE)).toEqual(new Date("2033-11-16T00:00:00Z"));
    expect(recordRetentionEnds("2026-07-01", 7, JUNE)).toEqual(new Date("2034-11-16T00:00:00Z"));
  });

  it("with a December 31 year end, keeps a record through May 15 of the year after its fiscal year's deadline year", () => {
    expect(recordRetentionEnds("2026-01-01", 7, DECEMBER)).toEqual(new Date("2034-05-16T00:00:00Z"));
    expect(recordRetentionEnds("2026-12-31", 7, DECEMBER)).toEqual(new Date("2034-05-16T00:00:00Z"));
    expect(recordRetentionEnds("2027-01-01", 7, DECEMBER)).toEqual(new Date("2035-05-16T00:00:00Z"));
  });

  it("reads an ISO timestamp by its UTC day", () => {
    expect(recordRetentionEnds("2026-06-30T23:59:59.999Z", 7, JUNE)).toEqual(new Date("2033-11-16T00:00:00Z"));
    expect(recordRetentionEnds("2026-07-01T00:00:00.000Z", 7, JUNE)).toEqual(new Date("2034-11-16T00:00:00Z"));
  });
});

describe("recordRetentionCutoff", () => {
  it("with a June 30 year end, moves to the next fiscal year on November 16, not before", () => {
    expect(recordRetentionCutoff(new Date("2033-11-15T23:59:59Z"), 7, JUNE)).toEqual(new Date("2025-07-01T00:00:00Z"));
    expect(recordRetentionCutoff(new Date("2033-11-16T00:00:00Z"), 7, JUNE)).toEqual(new Date("2026-07-01T00:00:00Z"));
    expect(recordRetentionCutoff(new Date("2034-03-01T00:00:00Z"), 7, JUNE)).toEqual(new Date("2026-07-01T00:00:00Z"));
  });

  it("with a December 31 year end, moves to the next fiscal year on May 16, not before", () => {
    expect(recordRetentionCutoff(new Date("2034-05-15T23:59:59Z"), 7, DECEMBER)).toEqual(new Date("2026-01-01T00:00:00Z"));
    expect(recordRetentionCutoff(new Date("2034-05-16T00:00:00Z"), 7, DECEMBER)).toEqual(new Date("2027-01-01T00:00:00Z"));
    expect(recordRetentionCutoff(new Date("2034-12-31T00:00:00Z"), 7, DECEMBER)).toEqual(new Date("2027-01-01T00:00:00Z"));
  });

  it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
    "agrees with recordRetentionEnds for a year ending in month %i: a record is due exactly when it is dated before the cutoff",
    (month) => {
      const days = ["2025-01-01", "2025-06-30", "2025-07-01", "2025-12-31", "2026-03-31", "2026-06-30", "2026-07-01", "2026-12-31", "2027-06-30"];
      const nows = ["2033-01-01", "2033-05-15", "2033-05-16", "2033-11-15", "2033-11-16", "2034-01-01", "2034-07-01", "2034-11-16"];
      for (const n of nows) {
        const now = new Date(`${n}T00:00:00Z`);
        const cutoff = recordRetentionCutoff(now, 7, month);
        for (const day of days) {
          const at = new Date(`${day}T12:00:00Z`);
          expect(recordRetentionEnds(day, 7, month) <= now, `${day} at ${n}`).toBe(at < cutoff);
        }
      }
    },
  );
});
