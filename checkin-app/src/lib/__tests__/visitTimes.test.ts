import { parseVisitTime, departureAfterArrival, withinMaxDuration, isUnchangedTime, departureError, visitSpanError, visitFormErrors, visitEditErrors, recordedVisitTime, SELF_ENTRY_SKEW_MS } from "../visitTimes";

const now = new Date("2026-07-04T12:00:00Z");

describe("parseVisitTime", () => {
  it("rejects an invalid string per field", () => {
    expect(parseVisitTime("not-a-date", "arrival", now)).toEqual({
      ok: false,
      error: "Invalid arrival time",
    });
    expect(parseVisitTime("not-a-date", "departure", now)).toEqual({
      ok: false,
      error: "Invalid departure time",
    });
  });

  it("rejects a day the calendar lacks per field", () => {
    expect(parseVisitTime("2026-02-31T10:00:00Z", "arrival", now)).toEqual({ ok: false, error: "Invalid arrival time" });
    expect(parseVisitTime("2026-02-31T10:00:00Z", "departure", now)).toEqual({ ok: false, error: "Invalid departure time" });
  });

  it("rejects a future time with the right wording per field", () => {
    const future = new Date(now.getTime() + 60_000).toISOString();
    expect(parseVisitTime(future, "arrival", now)).toEqual({
      ok: false,
      error: "Arrival time cannot be in the future.",
    });
    expect(parseVisitTime(future, "departure", now)).toEqual({
      ok: false,
      error: "Departure time cannot be in the future.",
    });
  });

  it("accepts a valid past time", () => {
    const past = "2026-07-04T11:00:00Z";
    expect(parseVisitTime(past, "arrival", now)).toEqual({
      ok: true,
      value: new Date(past),
    });
  });
});

describe("departureAfterArrival", () => {
  const arrived = new Date("2026-07-04T10:00:00Z");
  it("true when strictly after", () => {
    expect(departureAfterArrival(arrived, new Date("2026-07-04T11:00:00Z"))).toBe(true);
  });
  it("false when equal (zero-length rejected)", () => {
    expect(departureAfterArrival(arrived, new Date("2026-07-04T10:00:00Z"))).toBe(false);
  });
  it("false when before", () => {
    expect(departureAfterArrival(arrived, new Date("2026-07-04T09:00:00Z"))).toBe(false);
  });
});

describe("withinMaxDuration", () => {
  const arrived = new Date("2026-07-04T10:00:00Z");
  it("true under 24h", () => {
    expect(withinMaxDuration(arrived, new Date("2026-07-05T09:00:00Z"))).toBe(true);
  });
  it("true at exactly 24h", () => {
    expect(withinMaxDuration(arrived, new Date("2026-07-05T10:00:00Z"))).toBe(true);
  });
  it("false past 24h", () => {
    expect(withinMaxDuration(arrived, new Date("2026-07-05T10:00:01Z"))).toBe(false);
  });
});

describe("visitSpanError", () => {
  const arrived = new Date("2026-07-04T10:00:00Z");
  it("refuses a departure at or before the arrival", () => {
    expect(visitSpanError(arrived, new Date("2026-07-04T10:00:00Z"))).toBe("Departure time must be after arrival time");
    expect(visitSpanError(arrived, new Date("2026-07-04T09:00:00Z"))).toBe("Departure time must be after arrival time");
  });
  it("refuses a visit longer than 24 hours, and allows exactly 24", () => {
    expect(visitSpanError(arrived, new Date("2026-07-05T10:00:01Z"))).toBe("A visit cannot be longer than 24 hours.");
    expect(visitSpanError(arrived, new Date("2026-07-05T10:00:00Z"))).toBeUndefined();
  });
  it("says nothing for an ordinary visit", () => {
    expect(visitSpanError(arrived, new Date("2026-07-04T11:00:00Z"))).toBeUndefined();
  });
});

describe("departureError", () => {
  const arrived = "2026-07-04T10:00";
  it("says nothing while either time is blank", () => {
    expect(departureError("", "2026-07-04T09:00")).toBeUndefined();
    expect(departureError(arrived, "")).toBeUndefined();
  });
  it("says nothing when a time does not parse", () => {
    expect(departureError("not-a-date", "2026-07-04T09:00")).toBeUndefined();
    expect(departureError(arrived, "not-a-date")).toBeUndefined();
  });
  it("refuses a departure at or before the arrival", () => {
    expect(departureError(arrived, arrived)).toBe("Departure time must be after arrival time");
    expect(departureError(arrived, "2026-07-04T09:00")).toBe("Departure time must be after arrival time");
  });
  it("refuses a visit longer than 24 hours, and allows exactly 24", () => {
    expect(departureError(arrived, "2026-07-05T10:01")).toBe("A visit cannot be longer than 24 hours.");
    expect(departureError(arrived, "2026-07-05T10:00")).toBeUndefined();
  });
});

describe("isUnchangedTime", () => {
  const stored = new Date("2026-07-04T09:58:45Z");
  it("true for the stored time truncated to its minute", () => {
    expect(isUnchangedTime(new Date("2026-07-04T09:58:00Z"), stored)).toBe(true);
  });
  it("false for a different minute", () => {
    expect(isUnchangedTime(new Date("2026-07-04T09:59:00Z"), stored)).toBe(false);
  });
  it("false when nothing is stored", () => {
    expect(isUnchangedTime(stored, null)).toBe(false);
  });
});

describe("visitFormErrors", () => {
  const skew = { skewMs: SELF_ENTRY_SKEW_MS };
  const ahead = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
  const arrived = "2026-07-03T10:00:00Z";
  const FUTURE_ARRIVAL = "Arrival time cannot be in the future.";
  const FUTURE_DEPARTURE = "Departure time cannot be in the future.";
  const NOT_AFTER = "Departure time must be after arrival time";

  it.each([
    ["an ordinary visit", arrived, "2026-07-03T11:00:00Z", {}, {}],
    ["both times missing", "", null, {}, { arrivedAt: "Arrival time is required", departedAt: "Departure time is required." }],
    ["times that are not real", "not-a-date", "2026-02-31T10:00:00Z", {}, { arrivedAt: "Invalid arrival time", departedAt: "Invalid departure time" }],
    ["a departure at the arrival", arrived, arrived, {}, { departedAt: NOT_AFTER }],
    ["a departure before the arrival", arrived, "2026-07-03T09:00:00Z", {}, { departedAt: NOT_AFTER }],
    ["exactly 24 hours", arrived, "2026-07-04T10:00:00Z", {}, {}],
    ["24 hours and a minute", arrived, "2026-07-04T10:01:00Z", {}, { departedAt: "A visit cannot be longer than 24 hours." }],
    ["a departure 4 minutes ahead, no skew", "2026-07-04T10:00:00Z", ahead(4), {}, { departedAt: FUTURE_DEPARTURE }],
    ["a departure 6 minutes ahead, no skew", "2026-07-04T10:00:00Z", ahead(6), {}, { departedAt: FUTURE_DEPARTURE }],
    ["a departure 4 minutes ahead, with the skew", "2026-07-04T10:00:00Z", ahead(4), skew, {}],
    ["a departure 6 minutes ahead, with the skew", "2026-07-04T10:00:00Z", ahead(6), skew, { departedAt: FUTURE_DEPARTURE }],
    ["both times 6 minutes ahead, with the skew", ahead(6), ahead(6), skew, { arrivedAt: FUTURE_ARRIVAL, departedAt: FUTURE_DEPARTURE }],
    ["two times inside the skew, which both become now", ahead(1), ahead(4), skew, { departedAt: NOT_AFTER }],
    ["24 hours to now, departing inside the skew", "2026-07-03T12:00:00Z", ahead(4), skew, {}],
  ])("%s", (_case, arrivedAt, departedAt, options, expected) => {
    expect(visitFormErrors(arrivedAt, departedAt, now, options)).toEqual(expected);
  });

  it("records a time inside the skew as now, and any other as given", () => {
    expect(recordedVisitTime(ahead(4), now)).toEqual(now);
    expect(recordedVisitTime(arrived, now)).toEqual(new Date(arrived));
  });
});

describe("visitEditErrors", () => {
  const stored = { arrivedAt: "2026-07-03T10:00:10.000Z", departedAt: "2026-07-03T10:00:10.000Z" };
  it("says nothing while both times are the stored ones, whatever they are", () => {
    expect(visitEditErrors(stored, stored.arrivedAt, stored.departedAt, now)).toEqual({});
  });
  it("checks the pair once either time changes", () => {
    expect(visitEditErrors(stored, "2026-07-03T10:01:00.000Z", stored.departedAt, now)).toEqual({ departedAt: "Departure time must be after arrival time" });
  });

  describe("on a clock two minutes slow, with a departure one minute ago", () => {
    const recent = { arrivedAt: "2026-07-03T10:00:00.000Z", departedAt: "2026-07-03T11:59:00.000Z" };
    const slow = new Date("2026-07-03T11:58:00.000Z");
    it("accepts the untouched departure when only the arrival changes", () => {
      expect(visitEditErrors(recent, "2026-07-03T10:30:00.000Z", recent.departedAt, slow)).toEqual({});
    });
    it("still refuses a changed departure in the future", () => {
      expect(visitEditErrors(recent, recent.arrivedAt, "2026-07-03T12:30:00.000Z", slow)).toEqual({ departedAt: "Departure time cannot be in the future." });
    });
    it("still refuses a changed arrival in the future", () => {
      expect(visitEditErrors(recent, "2026-07-03T12:30:00.000Z", recent.departedAt, slow)).toEqual({ arrivedAt: "Arrival time cannot be in the future." });
    });
  });
});
