// A record's retention period counts from its fiscal year's Form 990 deadline.

export const DEFAULT_FISCAL_YEAR_END_MONTH = 6;

/**
 * The month (1–12) whose last day ends the fiscal year, from the FISCAL_YEAR_END_MONTH env value.
 * Unset or blank means June. Anything else throws, so a bad value stops the process at startup
 * rather than deleting records on the wrong schedule.
 */
export function parseFiscalYearEndMonth(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_FISCAL_YEAR_END_MONTH;
  const month = Number(raw);
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error(`FISCAL_YEAR_END_MONTH must be a whole number from 1 to 12, got "${raw}"`);
  }
  return month;
}

/** The Form 990 deadline for the fiscal year ending in `fiscalYearEndMonth` of `year`: the 15th day of the 5th month after. */
function form990Due(year: number, fiscalYearEndMonth: number): Date {
  // Date.UTC months count from 0 and roll past December into the next year.
  return new Date(Date.UTC(year, fiscalYearEndMonth - 1 + 5, 15));
}

/**
 * The first day a record dated `day` (YYYY-MM-DD, or an ISO timestamp read in UTC) may be deleted,
 * when it is kept `keepYears` past its fiscal year's Form 990 deadline. It is kept through the
 * deadline day itself.
 */
export function recordRetentionEnds(day: string, keepYears: number, fiscalYearEndMonth: number): Date {
  const year = Number(day.slice(0, 4));
  const fiscalYearEnd = Number(day.slice(5, 7)) > fiscalYearEndMonth ? year + 1 : year;
  const due = form990Due(fiscalYearEnd + keepYears, fiscalYearEndMonth);
  return new Date(due.getTime() + 24 * 60 * 60 * 1000);
}

/**
 * The start of the oldest fiscal year still kept at `now`: every record dated before it is past
 * recordRetentionEnds, and none dated at or after it is.
 */
export function recordRetentionCutoff(now: Date, keepYears: number, fiscalYearEndMonth: number): Date {
  const lastMonth = String(fiscalYearEndMonth).padStart(2, "0");
  let fiscalYearEnd = now.getUTCFullYear() - keepYears;
  while (recordRetentionEnds(`${fiscalYearEnd}-${lastMonth}-01`, keepYears, fiscalYearEndMonth) > now) fiscalYearEnd--;
  // Date.UTC months count from 0, so fiscalYearEndMonth is the month after the year ends.
  return new Date(Date.UTC(fiscalYearEnd, fiscalYearEndMonth, 1));
}
