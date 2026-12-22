/**
 * @jest-environment node
 */
import type { DbClient } from "@/lib/db-client";
import { bgObligatedWhere } from "@/lib/person/filters";
import { checkLapseDay, inLapseWarningWindow, nextYearStart, upcomingCheckLapses } from "../upcomingCheckLapses";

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

describe("checkLapseDay", () => {
    const today = day("2027-06-15");
    const next = day("2027-09-01");

    it("is the first day the check no longer counts, for a check valid today that lapses before the boundary", () => {
        expect(checkLapseDay(adult(day("2025-07-10")), today, next, 24)).toEqual(day("2027-07-11"));
    });

    it("is the boundary day for a check whose last valid day is the day before", () => {
        expect(checkLapseDay(adult(day("2025-08-31")), today, next, 24)).toEqual(day("2027-09-01"));
    });

    it("is null for a check still valid on the boundary day", () => {
        expect(checkLapseDay(adult(day("2025-09-01")), today, next, 24)).toBeNull();
    });

    it("is null for a check already lapsed today, which the needed list covers", () => {
        expect(checkLapseDay(adult(day("2025-06-14")), today, next, 24)).toBeNull();
    });

    it("counts a check through the whole end of a month whose cutoff month is shorter", () => {
        const check = adult(day("2025-03-01"));
        for (const today of ["2027-05-29", "2027-05-30", "2027-05-31", "2027-06-01"]) {
            expect(checkLapseDay(check, day(today), next, 27)).toEqual(day("2027-06-02"));
        }
    });

    it("is null for someone with no check, a minor, or an unknown age", () => {
        expect(checkLapseDay(adult(null), today, next, 24)).toBeNull();
        expect(checkLapseDay({ dateOfBirth: day("2015-01-01"), isDeclaredAdult: false, ageToCome: null, lastBackgroundCheck: day("2025-07-10") }, today, next, 24)).toBeNull();
        expect(checkLapseDay({ dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, lastBackgroundCheck: day("2025-07-10") }, today, next, 24)).toBeNull();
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

    it("lists only the people whose check lapses before the next boundary, with the day it lapses", async () => {
        findPeople.mockResolvedValue([
            { id: 1, name: "Lapsing", householdId: 10, ...adult(day("2025-07-10")) },
            { id: 2, name: "Still fresh", householdId: 11, ...adult(day("2026-01-01")) },
            { id: 3, name: "", householdId: 12, ...adult(day("2025-08-31")) },
        ] as never);
        await expect(upcomingCheckLapses(db, SETTINGS, today)).resolves.toEqual({
            policySet: true,
            boundary: "2027-09-01T00:00:00.000Z",
            people: [
                { personId: 1, name: "Lapsing", householdId: 10, lastBackgroundCheck: "2025-07-10T00:00:00.000Z", lapsesOn: "2027-07-11T00:00:00.000Z" },
                { personId: 3, name: "Person #3", householdId: 12, lastBackgroundCheck: "2025-08-31T00:00:00.000Z", lapsesOn: "2027-09-01T00:00:00.000Z" },
            ],
        });
    });
});
