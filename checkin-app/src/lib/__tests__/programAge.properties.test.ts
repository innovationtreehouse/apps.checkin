/** @jest-environment node */
import * as fc from "fast-check";
import { ageBand, isKnownAdult, isYouthPerson, type AgeFacts } from "@/lib/programAge";
import { addDays, calendarDay, isoDay, type CalendarDay } from "@/lib/time";

// The fixed seed gives every run the same inputs.
const RUNS = { seed: 20270101, numRuns: 500 };

/** `born` is the day behind `person.dateOfBirth`, whichever shape that takes. */
type Case<Born extends CalendarDay | null = CalendarDay | null> = { today: CalendarDay; born: Born; person: AgeFacts };

/** `calendarDay` rolls a 29 February birthday over to 1 March in a year without one. */
const eighteenthBirthday = (born: CalendarDay) => calendarDay(born.getUTCFullYear() + 18, born.getUTCMonth(), born.getUTCDate());

// Every day of 2026 to 2030, with 2028's leap day in the middle year.
const anyToday = fc.integer({ min: 0, max: 1825 }).map((n) => addDays(calendarDay(2026, 0, 1), n));
const daysFromBirthday = fc.integer({ min: -3, max: 3 });

const anyAge = fc
    .record({ today: anyToday, daysOld: fc.integer({ min: 0, max: 90 * 365 }) })
    .map(({ today, daysOld }) => ({ today, born: addDays(today, -daysOld) }));
const aboutEighteen = fc
    .record({ today: anyToday, days: daysFromBirthday })
    .map(({ today, days }) => ({ today, born: calendarDay(today.getUTCFullYear() - 18, today.getUTCMonth(), today.getUTCDate() + days) }));
const aboutEighteenBornOnLeapDay = fc
    .record({ year: fc.constantFrom(2008, 2012), days: daysFromBirthday })
    .map(({ year, days }) => ({ today: addDays(calendarDay(year + 18, 2, 1), days), born: calendarDay(year, 1, 29) }));

const otherFacts: fc.Arbitrary<Omit<AgeFacts, "dateOfBirth">> = fc.record({
    isDeclaredAdult: fc.constantFrom<AgeFacts["isDeclaredAdult"]>(true, false, null, undefined),
    ageToCome: fc.constantFrom<AgeFacts["ageToCome"]>("ADULT", "CHILD", null, undefined),
});

const withBirthDate: fc.Arbitrary<Case<CalendarDay>> = fc
    .record({
        days: fc.oneof(anyAge, aboutEighteen, aboutEighteenBornOnLeapDay),
        shape: fc.constantFrom("date", "day", "timestamp"),
        facts: otherFacts,
    })
    .map(({ days: { today, born }, shape, facts }) => {
        const dateOfBirth = shape === "date" ? born : shape === "day" ? isoDay(born) : born.toISOString();
        return { today, born, person: { dateOfBirth, ...facts } };
    });
const withoutBirthDate: fc.Arbitrary<Case<null>> = fc
    .record({ today: anyToday, facts: otherFacts })
    .map(({ today, facts }) => ({ today, born: null, person: { dateOfBirth: null, ...facts } }));
const anyone: fc.Arbitrary<Case> = fc.oneof(withBirthDate, withoutBirthDate);

const youthOptions = fc.constantFrom<Parameters<typeof isYouthPerson>[2]>(undefined, { unknownIs: "youth" }, { unknownIs: "adult" });

describe("ageBand, for any person and day", () => {
    it("never makes one person both a known adult and a youth", async () => {
        await fc.assert(
            fc.property(anyone, youthOptions, ({ person, today }, opts) => {
                const knownAdult = isKnownAdult(person, today);
                const youth = isYouthPerson(person, today, opts);
                expect(knownAdult && youth).toBe(false);
            }),
            RUNS,
        );
    });

    it("is adult exactly when the person is a known adult", async () => {
        await fc.assert(
            fc.property(anyone, ({ person, today }) => {
                expect(isKnownAdult(person, today)).toBe(ageBand(person, today) === "adult");
            }),
            RUNS,
        );
    });

    it("goes by the birth date alone when there is one, and is never unknown", async () => {
        await fc.assert(
            fc.property(withBirthDate, otherFacts, ({ person, today }, changed) => {
                const band = ageBand(person, today);
                expect(band).not.toBe("unknown");
                expect(ageBand({ ...person, ...changed }, today)).toBe(band);
            }),
            RUNS,
        );
    });

    it("is adult from the 18th birthday on, and youth before it", async () => {
        await fc.assert(
            fc.property(withBirthDate, ({ person, today, born }) => {
                expect(ageBand(person, today)).toBe(today >= eighteenthBirthday(born) ? "adult" : "youth");
            }),
            RUNS,
        );
    });

    it("turns someone born on 29 February 18 on 1 March in a year with no 29 February", () => {
        const person = { dateOfBirth: "2008-02-29", ageToCome: null };
        expect(ageBand(person, calendarDay(2026, 1, 28))).toBe("youth");
        expect(ageBand(person, calendarDay(2026, 2, 1))).toBe("adult");
    });

    it("is adult for a declared adult with no birth date, whatever age is to come", async () => {
        await fc.assert(
            fc.property(withoutBirthDate, ({ person, today }) => {
                expect(ageBand({ ...person, isDeclaredAdult: true }, today)).toBe("adult");
            }),
            RUNS,
        );
    });

    it("is unknown exactly when there is no birth date, no declaration and no age to come", async () => {
        await fc.assert(
            fc.property(anyone, ({ person, today, born }) => {
                const nothingOnFile = born === null && !person.isDeclaredAdult && !person.ageToCome;
                expect(ageBand(person, today) === "unknown").toBe(nothingOnFile);
            }),
            RUNS,
        );
    });

    it("stays adult on every later day once adult by birth date", async () => {
        const daysLater = fc.oneof(fc.integer({ min: 1, max: 7 }), fc.integer({ min: 1, max: 40 * 365 }));
        await fc.assert(
            fc.property(withBirthDate, daysLater, ({ person, today }, days) => {
                if (ageBand(person, today) !== "adult") return;
                expect(ageBand(person, addDays(today, days))).toBe("adult");
            }),
            RUNS,
        );
    });

    it("is tried on inputs that reach every outcome and the days around an 18th birthday", async () => {
        const reached = (await fc.sample(anyone, RUNS)).flatMap(({ person, today, born }) => {
            const band = ageBand(person, today);
            if (born === null) {
                if (band === "unknown") return ["unknown"];
                return [`${band} by ${person.isDeclaredAdult ? "declaration" : "age to come"}`];
            }
            const labels = [`${band} by birth date`];
            const who = isoDay(born).endsWith("-02-29") ? "born on 29 February" : "born on another day";
            const birthday = eighteenthBirthday(born);
            if (isoDay(today) === isoDay(birthday)) labels.push(`18th birthday, ${who}`);
            if (isoDay(today) === isoDay(addDays(birthday, -1))) labels.push(`day before the 18th birthday, ${who}`);
            return labels;
        });
        expect(new Set(reached)).toEqual(new Set([
            "adult by birth date",
            "youth by birth date",
            "adult by declaration",
            "adult by age to come",
            "youth by age to come",
            "unknown",
            "18th birthday, born on another day",
            "18th birthday, born on 29 February",
            "day before the 18th birthday, born on another day",
            "day before the 18th birthday, born on 29 February",
        ]));
    });
});
