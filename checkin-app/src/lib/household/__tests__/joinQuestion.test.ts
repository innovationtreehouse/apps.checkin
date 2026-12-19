/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";
import { asksHouseholdQuestion, answerHouseholdQuestion, JoinQuestionError } from "@/lib/household/joinQuestion";
import type { DbClient } from "@/lib/db-client";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { $transaction: jest.fn() } }));
jest.mock("@/lib/appSettings", () => ({ orgToday: jest.fn().mockResolvedValue(new Date("2026-12-18T00:00:00Z")) }));

const ADULT_DOB = new Date("1990-01-01T00:00:00Z");

describe("asksHouseholdQuestion", () => {
    const db = {
        person: {
            findUnique: jest.fn(),
            findFirst: jest.fn().mockResolvedValue({ id: 2 }),
        },
    };
    const ask = (person: { dateOfBirth: Date | null; isDeclaredAdult: boolean }) => {
        db.person.findUnique.mockResolvedValue({ householdId: 7, _count: { accounts: 0 }, ...person });
        return asksHouseholdQuestion(db as unknown as DbClient, 1);
    };

    it("asks an adult by birth date", async () => {
        expect(await ask({ dateOfBirth: ADULT_DOB, isDeclaredAdult: false })).toBe(true);
    });

    it("asks a declared adult with no birth date", async () => {
        expect(await ask({ dateOfBirth: null, isDeclaredAdult: true })).toBe(true);
    });

    it("does not ask a person with no birth date and no adult declaration", async () => {
        expect(await ask({ dateOfBirth: null, isDeclaredAdult: false })).toBe(false);
    });
});

describe("answerHouseholdQuestion", () => {
    const tx = { person: { findUnique: jest.fn() } };

    beforeEach(() => {
        (prisma.$transaction as unknown as jest.Mock).mockImplementation((fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
    });

    it("refuses a person with no birth date and no adult declaration as a youth", async () => {
        tx.person.findUnique.mockResolvedValue({
            householdId: 7, email: "a@example.com", dateOfBirth: null, isDeclaredAdult: false, householdJoinPending: true,
        });
        await expect(answerHouseholdQuestion(1, true)).rejects.toEqual(new JoinQuestionError("youth"));
    });
});
