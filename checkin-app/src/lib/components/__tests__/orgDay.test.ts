import { orgDay, orgDayStart } from "../ports";

jest.mock("@/lib/appSettings", () => ({ resolveDisplayTimezone: async () => "America/Chicago" }));

it("reads an evening moment as the org's day, not the UTC day", async () => {
  // 19:30 on 22 December in Chicago.
  expect(await orgDay(new Date("2026-12-23T01:30:00Z"))).toBe("2026-12-22");
});

it.each([
  ["an evening when UTC is on the next day", "2026-12-23T01:30:00Z", "2026-12-22T06:00:00.000Z"],
  ["the evening after clocks go forward", "2026-03-09T01:00:00Z", "2026-03-08T06:00:00.000Z"],
  ["the evening after clocks go back", "2026-11-02T01:00:00Z", "2026-11-01T05:00:00.000Z"],
])("starts the org's day at its own midnight: %s", async (_name, at, start) => {
  expect((await orgDayStart(new Date(at))).toISOString()).toBe(start);
});
