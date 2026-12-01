import { pinTimezone } from "../tz";

const utcMidnightDay = new Date("2024-08-15T00:00:00.000Z");

describe("pinTimezone", () => {
  describe("inside a pinned suite", () => {
    pinTimezone("America/Chicago");

    it("moves Intl's default zone", () => {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("America/Chicago");
    });

    it("moves Date's local fields", () => {
      expect(utcMidnightDay.getDate()).toBe(14);
      expect(utcMidnightDay.getHours()).toBe(19);
    });

    it("renders a UTC-midnight day through toLocaleDateString as the day before", () => {
      expect(utcMidnightDay.toLocaleDateString("en-US")).toBe("8/14/2024");
    });
  });

  describe("after a pinned suite", () => {
    it("is back on UTC", () => {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("UTC");
      expect(utcMidnightDay.getDate()).toBe(15);
    });
  });
});
