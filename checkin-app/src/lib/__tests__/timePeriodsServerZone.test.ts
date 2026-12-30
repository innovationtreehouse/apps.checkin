/**
 * @jest-environment ./test/tzNodeEnvironment.mjs
 *
 * A period starts at the same instant whatever zone the server runs in. Beirut has no
 * midnight on 2026-03-29, the Sunday that starts the week under test.
 */
import { getPeriodStart, type PeriodType } from "@/lib/timePeriods";
import { pinTimezone } from "@/test-helpers/tz";

describe.each(["UTC", "Asia/Beirut"])("getPeriodStart with the server in %s", (serverZone) => {
    pinTimezone(serverZone);

    it.each<[PeriodType, string]>([
        ["week", "2026-03-29T05:00:00.000Z"],
        ["month", "2026-03-01T06:00:00.000Z"],
        ["quarter", "2026-01-01T06:00:00.000Z"],
        ["year", "2026-01-01T06:00:00.000Z"],
    ])("starts the %s at the org's midnight", (period, expected) => {
        const instant = new Date("2026-03-31T18:00:00.000Z");
        expect(getPeriodStart(instant, period, "America/Chicago").toISOString()).toBe(expected);
    });
});
