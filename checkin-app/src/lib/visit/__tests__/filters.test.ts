import { arrivedInPastDays } from "@/lib/visit/filters";

const ZONE = "America/Chicago";

describe("arrivedInPastDays", () => {
    it("counts back from the zone's day on an evening when UTC is already on the next one", () => {
        const now = new Date("2026-12-23T03:30:00.000Z"); // 22 December, 9:30 PM in the zone
        expect(arrivedInPastDays(14, now, ZONE)).toEqual({ gte: new Date("2026-12-08T06:00:00.000Z"), lte: now });
        expect(arrivedInPastDays(7, now, ZONE)).toEqual({ gte: new Date("2026-12-15T06:00:00.000Z"), lte: now });
    });

    it("starts at local midnight across the start of daylight saving", () => {
        const now = new Date("2026-03-10T17:00:00.000Z");
        expect(arrivedInPastDays(7, now, ZONE)).toEqual({ gte: new Date("2026-03-03T06:00:00.000Z"), lte: now });
    });

    it("starts at local midnight across the end of daylight saving", () => {
        const now = new Date("2026-11-04T05:30:00.000Z"); // 3 November, 11:30 PM in the zone
        expect(arrivedInPastDays(7, now, ZONE)).toEqual({ gte: new Date("2026-10-27T05:00:00.000Z"), lte: now });
    });
});
