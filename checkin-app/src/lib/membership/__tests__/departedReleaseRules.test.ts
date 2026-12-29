import { departedBlock, releaseHouseholds, releaseSubjects } from "@/lib/membership/rules/departedRelease";

const HOME = 10;
const block = { reviewIds: [1, 2], from: "PENDING_PAYMENT" };
const review = (id: number, personId: number, householdId: number) => ({ id, subjectPerson: { id: personId, householdId } });
const unnamed = (id: number) => ({ id, subjectPerson: null });

describe("departedBlock", () => {
    it.each([
        ["the application has no recorded check-review block", null, [], 0],
        ["no recorded review is still blocked", block, [], 0],
        ["the only blocking review names nobody", block, [unnamed(1)], 0],
        ["a blocking review names nobody beside one that names someone who left", block, [review(1, 5, 20), unnamed(2)], 0],
        ["the blocking review's person is still in the household", block, [review(1, 5, HOME)], 0],
        ["one of two people is still in the household", block, [review(1, 5, 20), review(2, 6, HOME)], 0],
        ["someone in the household holds a blocked review", block, [review(1, 5, 20)], 1],
    ])("can't be released when %s", (_label, recorded, blocking, presentBlocked) => {
        expect(departedBlock(HOME, recorded, blocking, presentBlocked)).toBeNull();
    });

    it("covers the still-blocked reviews and their people, and keeps the step it was blocked from", () => {
        expect(departedBlock(HOME, block, [review(2, 5, 20)], 0)).toEqual({ from: "PENDING_PAYMENT", reviewIds: [2], people: [{ id: 5, householdId: 20 }] });
    });

    it("keeps an unrecorded step as undefined", () => {
        expect(departedBlock(HOME, { reviewIds: [1], from: undefined }, [review(1, 5, 20)], 0)).toEqual({ from: undefined, reviewIds: [1], people: [{ id: 5, householdId: 20 }] });
    });

    it("names a person with two blocking reviews once, and keeps both reviews", () => {
        expect(departedBlock(HOME, block, [review(1, 5, 20), review(2, 5, 20)], 0)).toMatchObject({ reviewIds: [1, 2], people: [{ id: 5, householdId: 20 }] });
    });

    it("names both of two people now in one household", () => {
        expect(departedBlock(HOME, block, [review(1, 5, 20), review(2, 6, 20)], 0)).toMatchObject({
            reviewIds: [1, 2],
            people: [{ id: 5, householdId: 20 }, { id: 6, householdId: 20 }],
        });
    });
});

describe("who a release lands on", () => {
    const people = [{ id: 5, householdId: 20 }, { id: 6, householdId: 20 }, { id: 7, householdId: 30 }];

    it("is the released household and each departed person", () => {
        expect(releaseSubjects(HOME, people)).toEqual([{ householdId: HOME }, { personId: 5, householdId: 20 }, { personId: 6, householdId: 20 }, { personId: 7, householdId: 30 }]);
    });

    it("is in the released household and each person's current one", () => {
        expect(releaseHouseholds(HOME, people)).toEqual([HOME, 20, 20, 30]);
    });
});
