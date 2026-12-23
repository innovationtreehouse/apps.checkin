/**
 * @jest-environment node
 *
 * A household lead needs an age on file, except the founding lead of a new household;
 * a household's adult lead is one known to be 18 or over.
 */

import type { TxClient } from "@/lib/db-client";
import {
    addFoundingHouseholdLead,
    addHouseholdLead,
    HouseholdLeadAgeUnknownError,
    HouseholdLeadYouthError,
    householdHasAdultLead,
} from "@/lib/household/leads";
import { hasAdultLead } from "@/lib/household/adultLead";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/appSettings", () => ({ orgToday: jest.fn().mockResolvedValue(new Date("2026-11-30T00:00:00Z")) }));
jest.mock("@/lib/membership/personAgreementTriggers", () => ({ closePersonAgreementOnLead: jest.fn() }));

const TODAY = new Date("2026-11-30T00:00:00Z");
const HOUSEHOLD_ID = 7;
const ADULT_DOB = new Date("1990-05-01T00:00:00Z");
const YOUTH_DOB = new Date("2012-05-01T00:00:00Z");

type Age = { dateOfBirth: Date | null; isDeclaredAdult: boolean; ageToCome?: "ADULT" | "CHILD" };

function promotionTx(age: Age) {
    const tx = {
        $queryRaw: jest.fn(async (sql: TemplateStringsArray) =>
            sql.join("?").includes('"OrgMembership"') ? [{ status: "NONE" }] : [{ archivedAt: null }]),
        person: {
            findUnique: jest.fn().mockResolvedValue({ ...age, isHouseholdLead: false, householdId: HOUSEHOLD_ID }),
            count: jest.fn().mockResolvedValue(0),
            update: jest.fn(),
        },
    };
    return { tx, client: tx as unknown as TxClient };
}

describe("making someone a household lead", () => {
    test("someone with no date of birth and no over-25 declaration is refused", async () => {
        const { tx, client } = promotionTx({ dateOfBirth: null, isDeclaredAdult: false });
        await expect(addHouseholdLead(client, HOUSEHOLD_ID, 4)).rejects.toBeInstanceOf(HouseholdLeadAgeUnknownError);
        expect(tx.person.update).not.toHaveBeenCalled();
    });

    test("someone whose date of birth shows 18 or over is made a lead", async () => {
        const { tx, client } = promotionTx({ dateOfBirth: ADULT_DOB, isDeclaredAdult: false });
        await expect(addHouseholdLead(client, HOUSEHOLD_ID, 4)).resolves.toEqual({ created: true });
        expect(tx.person.update).toHaveBeenCalledWith({ where: { id: 4 }, data: { isHouseholdLead: true } });
    });

    test("someone declared over 25 is made a lead", async () => {
        const { tx, client } = promotionTx({ dateOfBirth: null, isDeclaredAdult: true });
        await expect(addHouseholdLead(client, HOUSEHOLD_ID, 4)).resolves.toEqual({ created: true });
        expect(tx.person.update).toHaveBeenCalled();
    });

    test("a youth is still refused as a youth", async () => {
        const { client } = promotionTx({ dateOfBirth: YOUTH_DOB, isDeclaredAdult: false });
        await expect(addHouseholdLead(client, HOUSEHOLD_ID, 4)).rejects.toBeInstanceOf(HouseholdLeadYouthError);
    });

    test("an adult whose exact age is to come is made a lead", async () => {
        const { client } = promotionTx({ dateOfBirth: null, isDeclaredAdult: false, ageToCome: "ADULT" });
        await expect(addHouseholdLead(client, HOUSEHOLD_ID, 4)).resolves.toEqual({ created: true });
    });

    test("a child whose birthdate is to come is refused, as a founding lead too", async () => {
        const { tx, client } = promotionTx({ dateOfBirth: null, isDeclaredAdult: false, ageToCome: "CHILD" });
        await expect(addHouseholdLead(client, HOUSEHOLD_ID, 4)).rejects.toBeInstanceOf(HouseholdLeadYouthError);
        await expect(addFoundingHouseholdLead(client, HOUSEHOLD_ID, 4)).rejects.toBeInstanceOf(HouseholdLeadYouthError);
        expect(tx.person.update).not.toHaveBeenCalled();
    });

    test("the founding lead of a new household needs no age yet", async () => {
        const { tx, client } = promotionTx({ dateOfBirth: null, isDeclaredAdult: false });
        await expect(addFoundingHouseholdLead(client, HOUSEHOLD_ID, 4)).resolves.toEqual({ created: true });
        expect(tx.person.update).toHaveBeenCalledWith({ where: { id: 4 }, data: { isHouseholdLead: true } });
    });
});

describe("hasAdultLead", () => {
    test.each<[string, Age[], boolean]>([
        ["a lead 18 or over by date of birth", [{ dateOfBirth: ADULT_DOB, isDeclaredAdult: false }], true],
        ["a lead declared over 25", [{ dateOfBirth: null, isDeclaredAdult: true }], true],
        ["a lead recorded as an adult", [{ dateOfBirth: null, isDeclaredAdult: false, ageToCome: "ADULT" }], true],
        ["only an under-18 lead", [{ dateOfBirth: YOUTH_DOB, isDeclaredAdult: false }], false],
        ["only a lead with no age", [{ dateOfBirth: null, isDeclaredAdult: false }], false],
        ["a youth lead beside an adult lead", [{ dateOfBirth: YOUTH_DOB, isDeclaredAdult: false }, { dateOfBirth: null, isDeclaredAdult: true }], true],
        ["no leads", [], false],
    ])("%s → %s", (_label, leads, expected) => {
        expect(hasAdultLead(leads.map((lead) => ({ ageToCome: null, ...lead })), TODAY)).toBe(expected);
    });
});

test("householdHasAdultLead reads the household's leads", async () => {
    const findMany = jest.fn().mockResolvedValue([{ dateOfBirth: YOUTH_DOB, isDeclaredAdult: false }]);
    const db = { person: { findMany } } as unknown as TxClient;
    await expect(householdHasAdultLead(db, HOUSEHOLD_ID, TODAY)).resolves.toBe(false);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: HOUSEHOLD_ID, isHouseholdLead: true } }));
});
