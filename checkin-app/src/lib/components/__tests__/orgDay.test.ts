import { orgDay } from "../ports";

jest.mock("@/lib/appSettings", () => ({ resolveDisplayTimezone: async () => "America/Chicago" }));

it("reads an evening moment as the org's day, not the UTC day", async () => {
  // 19:30 on 22 December in Chicago.
  expect(await orgDay(new Date("2026-12-23T01:30:00Z"))).toBe("2026-12-22");
});
