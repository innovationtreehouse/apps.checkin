import prisma from "@/lib/prisma";
import { householdPaymentViewer, seesHouseholdPaymentStatus } from "../paymentVisibility";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { person: { findFirst: jest.fn() } },
}));

const findFirst = prisma.person.findFirst as jest.Mock;
const on = (person: object) => findFirst.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, householdId: 7, ...person });

describe("householdPaymentViewer", () => {
    beforeEach(() => findFirst.mockReset());

    it.each([
        ["an adult by DOB", { dateOfBirth: "1990-01-01" }],
        ["a declared adult", { isDeclaredAdult: true }],
        ["an adult whose exact age is to come", { ageToCome: "ADULT" }],
    ])("gives %s lead the whole household", async (_label, age) => {
        on({ ...age, isHouseholdLead: true });
        const viewer = await householdPaymentViewer(1);
        expect(viewer).toEqual({ householdId: 7, isLead: true, paysOwnPlace: true });
        expect(seesHouseholdPaymentStatus(viewer)).toBe(true);
    });

    it.each([
        ["an adult by DOB", { dateOfBirth: "1990-01-01" }, true],
        ["a declared adult", { isDeclaredAdult: true }, true],
        ["an adult whose exact age is to come", { ageToCome: "ADULT" }, false],
    ])("gives %s who isn't a lead their own place only", async (_label, age, paysOwnPlace) => {
        on({ ...age, isHouseholdLead: false });
        const viewer = await householdPaymentViewer(1);
        expect(viewer).toEqual({ householdId: 7, isLead: false, paysOwnPlace });
        expect(seesHouseholdPaymentStatus(viewer)).toBe(false);
    });

    it.each([
        ["a youth lead", { dateOfBirth: "2015-01-01", isHouseholdLead: true }],
        ["a youth", { dateOfBirth: "2015-01-01", isHouseholdLead: false }],
        ["a lead of unknown age", { isHouseholdLead: true }],
        ["a member of unknown age", { isHouseholdLead: false }],
    ])("gives %s nothing", async (_label, person) => {
        on(person);
        await expect(householdPaymentViewer(1)).resolves.toBeNull();
    });
});
