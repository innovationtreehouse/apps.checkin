/**
 * @jest-environment node
 */
import type { DbClient } from "@/lib/db-client";
import { bgObligatedWhere } from "@/lib/person/filters";
import { bgCheckCountsOn } from "../renewal";
import { inLapseWarningWindow, nextYearStart, upcomingCheckLapses } from "../upcomingCheckLapses";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const BOUNDARY = day("2000-09-01");
const SETTINGS = { orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 24 };
const adult = (lastBackgroundCheck: Date | null) => ({ dateOfBirth: day("1980-01-01"), isDeclaredAdult: false, ageToCome: null, lastBackgroundCheck });
const findPeople = jest.fn();
const db = { person: { findMany: findPeople } } as unknown as DbClient;

beforeEach(() => findPeople.mockReset());

describe("nextYearStart", () => {
    it("is the boundary that opens the next membership year", () => {
        expect(nextYearStart(BOUNDARY, day("2026-11-29"))).toEqual(day("2027-09-01"));
        expect(nextYearStart(BOUNDARY, day("2027-08-31"))).toEqual(day("2027-09-01"));
    });

    it("on the boundary day itself is a year out, because the new year has begun", () => {
        expect(nextYearStart(BOUNDARY, day("2027-09-01"))).toEqual(day("2028-09-01"));
    });
});

describe("inLapseWarningWindow", () => {
    const next = day("2027-09-01");

    it("opens exactly three months before the boundary", () => {
        expect(inLapseWarningWindow(day("2027-06-01"), next)).toBe(true);
        expect(inLapseWarningWindow(day("2027-05-31"), next)).toBe(false);
    });

    it("stays open through the day before the boundary", () => {
        expect(inLapseWarningWindow(day("2027-08-31"), next)).toBe(true);
    });

    it("is closed on the boundary day, when the next boundary is a year out", () => {
        const today = day("2027-09-01");
        expect(inLapseWarningWindow(today, nextYearStart(BOUNDARY, today))).toBe(false);
    });
});

describe("who is listed", () => {
    const today = day("2027-06-15");
    const next = "2027-09-01T00:00:00.000Z";
    /** The day `person` is listed as lapsing on, or null when they are not listed. */
    const lapse = async (person: ReturnType<typeof adult> | Record<string, unknown>, on = today, settings = SETTINGS) => {
        findPeople.mockResolvedValue([{ id: 1, name: "A", householdId: 10, ...person }]);
        const view = await upcomingCheckLapses(db, settings, on);
        return view.policySet ? view.people[0]?.lapsesOn ?? null : null;
    };

    it("lists a check whose recheck period runs out mid-year as lapsing on the boundary, where it stops counting", async () => {
        expect(await lapse(adult(day("2025-07-10")))).toBe(next);
        expect(await lapse(adult(day("2025-08-31")))).toBe(next);
    });

    it("lists a check whose recheck period has already run out but that counts until the boundary", async () => {
        expect(await lapse(adult(day("2025-06-14")))).toBe(next);
        expect(await lapse(adult(day("2024-09-01")))).toBe(next);
    });

    it("leaves out a check that already stopped counting when this year began, which the needed list covers", async () => {
        expect(await lapse(adult(day("2024-08-31")))).toBeNull();
    });

    it("leaves out a check that still counts next year", async () => {
        expect(await lapse(adult(day("2025-09-01")))).toBeNull();
    });

    it("leaves out someone with no check, a minor, or an unknown age", async () => {
        expect(await lapse(adult(null))).toBeNull();
        expect(await lapse({ ...adult(day("2025-07-10")), dateOfBirth: day("2015-01-01") })).toBeNull();
        expect(await lapse({ ...adult(day("2025-07-10")), dateOfBirth: null })).toBeNull();
    });

    it.each([12, 24, 27, 29])("lists exactly the checks that count today and not at the boundary, at %i months", async (bgRecheckMonths) => {
        for (const boundary of ["2000-03-01", "2000-05-31", "2000-09-01"].map(day)) {
            const settings = { orgMembershipYearBoundary: boundary, bgRecheckMonths };
            const nextStart = nextYearStart(boundary, today);
            for (let t = day("2024-01-01").getTime(); t < today.getTime(); t += 86_400_000) {
                const check = new Date(t);
                const lapses = bgCheckCountsOn(check, settings, today) && !bgCheckCountsOn(check, settings, nextStart);
                expect([check, await lapse(adult(check), today, settings)]).toEqual([check, lapses ? nextStart.toISOString() : null]);
            }
        }
    });
});

describe("upcomingCheckLapses", () => {
    const today = day("2027-06-15");

    it("says the policy is unset, without reading anyone, when the recheck window or the boundary is unset", async () => {
        await expect(upcomingCheckLapses(db, { orgMembershipYearBoundary: BOUNDARY, bgRecheckMonths: 0 }, today)).resolves.toEqual({ policySet: false });
        await expect(upcomingCheckLapses(db, { orgMembershipYearBoundary: null, bgRecheckMonths: 24 }, today)).resolves.toEqual({ policySet: false });
        await expect(upcomingCheckLapses(db, null, today)).resolves.toEqual({ policySet: false });
        expect(findPeople).not.toHaveBeenCalled();
    });

    it("reads the check-obligated people with a check on file", async () => {
        findPeople.mockResolvedValue([]);
        await upcomingCheckLapses(db, SETTINGS, today);
        expect(findPeople.mock.calls[0][0]?.where).toEqual({ ...bgObligatedWhere(today), lastBackgroundCheck: { not: null } });
    });

    it("lists only the people whose check lapses at the next boundary, with that day", async () => {
        findPeople.mockResolvedValue([
            { id: 1, name: "Lapsing", householdId: 10, ...adult(day("2025-07-10")) },
            { id: 2, name: "Still fresh", householdId: 11, ...adult(day("2026-01-01")) },
            { id: 3, name: "", householdId: 12, ...adult(day("2025-08-31")) },
        ] as never);
        await expect(upcomingCheckLapses(db, SETTINGS, today)).resolves.toEqual({
            policySet: true,
            boundary: "2027-09-01T00:00:00.000Z",
            people: [
                { personId: 1, name: "Lapsing", householdId: 10, lastBackgroundCheck: "2025-07-10T00:00:00.000Z", lapsesOn: "2027-09-01T00:00:00.000Z" },
                { personId: 3, name: "Person #3", householdId: 12, lastBackgroundCheck: "2025-08-31T00:00:00.000Z", lapsesOn: "2027-09-01T00:00:00.000Z" },
            ],
        });
    });
});
