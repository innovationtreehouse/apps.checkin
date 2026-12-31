import type { AgeFacts } from "@/lib/programAge";
import { LEAD_PAYS_YOUR_PLACE, ONLY_LEAD_PAYS, payerRefusal } from "../payerRefusal";

const today = new Date("2026-06-15T00:00:00Z");
const noAge: AgeFacts = { dateOfBirth: null, isDeclaredAdult: false, ageToCome: null };
const born = (date: string): AgeFacts => ({ ...noAge, dateOfBirth: new Date(date) });
const over25: AgeFacts = { ...noAge, isDeclaredAdult: true };
const adultToCome: AgeFacts = { ...noAge, ageToCome: "ADULT" };

describe("payerRefusal", () => {
    it.each<[string, AgeFacts, string | null]>([
        ["on their 25th birthday", born("2001-06-15"), null],
        ["the day before their 25th birthday", born("2001-06-16"), LEAD_PAYS_YOUR_PLACE],
        ["on their 18th birthday", born("2008-06-15"), LEAD_PAYS_YOUR_PLACE],
        ["the day before their 18th birthday", born("2008-06-16"), ONLY_LEAD_PAYS],
        ["declared over 25 with no birth date", over25, null],
        ["declared over 25 with a birth date that says 20", { ...born("2006-01-01"), isDeclaredAdult: true }, LEAD_PAYS_YOUR_PLACE],
        ["an adult whose exact age is to come", adultToCome, LEAD_PAYS_YOUR_PLACE],
        ["a child whose exact age is to come", { ...noAge, ageToCome: "CHILD" }, ONLY_LEAD_PAYS],
        ["no age on file", noAge, ONLY_LEAD_PAYS],
    ])("answers a member who isn't a lead for their own place: %s", (_who, payer, refusal) => {
        expect(payerRefusal({ isLead: false, payer, ownPlaceOnly: true, today })).toBe(refusal);
    });

    it.each<[string, AgeFacts]>([["36", born("1990-01-01")], ["20", born("2006-01-01")]])(
        "refuses a member who isn't a lead a checkout holding someone else's place: %s", (_who, payer) => {
            expect(payerRefusal({ isLead: false, payer, ownPlaceOnly: false, today })).toBe(ONLY_LEAD_PAYS);
        });

    it.each<[string, AgeFacts]>([["18", born("2008-06-15")], ["over 25", over25], ["an adult whose exact age is to come", adultToCome]])(
        "lets a lead who is a known adult pay for anyone: %s", (_who, payer) => {
            expect(payerRefusal({ isLead: true, payer, ownPlaceOnly: false, today })).toBeNull();
        });

    it.each<[string, AgeFacts, RegExp]>([["under 18", born("2010-01-01"), /under 18/], ["no age on file", noAge, /date of birth/]])(
        "refuses a lead who is not a known adult: %s", (_who, payer, refusal) => {
            expect(payerRefusal({ isLead: true, payer, ownPlaceOnly: true, today })).toMatch(refusal);
        });
});
