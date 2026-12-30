/** @jest-environment node */
import { correctionSpan, firstNewShortfall, type Room } from "@/lib/supervisionHistory";

const at = (hhmm: string) => new Date(`2026-11-08T${hhmm}:00Z`);
const settings = { orgMembershipYearBoundary: new Date("2026-08-01T00:00:00Z"), bgRecheckMonths: 24 };

const clearedAdult = (householdId: number) => ({
    householdId, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, lastBackgroundCheck: new Date("2026-01-01T00:00:00Z"),
    household: { orgMembership: { status: "ACTIVE" as const } },
});
const youth = (householdId: number) => ({
    householdId, dateOfBirth: new Date("2014-05-01T00:00:00Z"), isDeclaredAdult: false, ageToCome: null, lastBackgroundCheck: null,
    household: { orgMembership: { status: "ACTIVE" as const } },
});

let nextId = 1;
const visit = (person: Room["visits"][number]["person"], from: string, to: string, meetings: { from: Date; to: Date }[] = []) =>
    ({ id: nextId++, arrivedAt: at(from), departedAt: at(to), person, meetings });
const room = (visits: Room["visits"]): Room => ({ visits, settings, timeZone: "America/Chicago" });

const adultA = visit(clearedAdult(1), "15:00", "20:00");
const adultB = visit(clearedAdult(2), "15:00", "20:00");
const kid = visit(youth(3), "16:00", "19:00");
const span = { from: at("15:00"), to: at("20:00") };

it("finds the first moment a removal leaves a youth short of two-deep", () => {
    expect(firstNewShortfall(room([adultA, adultB, kid]), room([adultA, kid]), span)).toEqual(at("16:00"));
});

it("finds where an extended youth departure runs past the shortfall the record already showed", () => {
    const shortB = { ...adultB, departedAt: at("18:00") };
    const longerKid = { ...kid, departedAt: at("19:30") };
    expect(firstNewShortfall(room([adultA, shortB, kid]), room([adultA, shortB, longerKid]), span)).toEqual(at("19:00"));
});

it("finds nothing when a youth's own household adult covers them", () => {
    const parent = visit(clearedAdult(3), "15:00", "20:00");
    expect(firstNewShortfall(room([adultA, adultB, kid, parent]), room([adultA, kid, parent]), span)).toBeNull();
});

it("finds nothing the record already showed short", () => {
    expect(firstNewShortfall(room([adultA, kid]), room([adultA, { ...kid, departedAt: at("18:00") }]), span)).toBeNull();
});

it("does not count an adult in their own program's meeting", () => {
    const inMeeting = { ...adultB, meetings: [{ from: at("15:30"), to: at("17:00") }] };
    expect(firstNewShortfall(room([adultA, adultB, kid]), room([adultA, inMeeting, kid]), span)).toEqual(at("16:00"));
});

it("spans both versions of a correction, an open end read as now", () => {
    const now = at("21:00");
    expect(correctionSpan({ arrivedAt: at("15:00"), departedAt: at("17:00") }, { arrivedAt: at("16:00"), departedAt: null }, now))
        .toEqual({ from: at("15:00"), to: now });
});
