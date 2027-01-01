import { type DestinationFacts, householdJoined, judgeDestination, judgeLeaving } from "../rules/boardDestination";

const CLEAR: DestinationFacts = { treehouseAccount: false, selfGrant: null, sameName: [], leaderless: false };
const selfGrant = { actorId: 3, affectedEntityId: 10, newData: {} };
const people = [{ id: 41, name: "Kid One", email: null }];

/** Each fact that refuses, with its refusal, in the order they are answered. */
const REFUSING: { facts: Partial<DestinationFacts>; refusal: NonNullable<ReturnType<typeof judgeDestination>> }[] = [
    { facts: { treehouseAccount: true }, refusal: { code: "treehouse_account" } },
    { facts: { selfGrant }, refusal: { code: "own_household", selfGrant } },
    { facts: { sameName: people }, refusal: { code: "same_name", people } },
    { facts: { leaderless: true }, refusal: { code: "no_lead" } },
];

describe("judgeDestination", () => {
    it("refuses nothing when no fact holds", () => {
        expect(judgeDestination(CLEAR)).toBeNull();
    });

    it.each(REFUSING)("refuses with $refusal.code", ({ facts, refusal }) => {
        expect(judgeDestination({ ...CLEAR, ...facts })).toEqual(refusal);
    });

    const pairs = REFUSING.flatMap((first, i) => REFUSING.slice(i + 1).map((second) => ({ first, second })));
    it.each(pairs)("answers $first.refusal.code ahead of $second.refusal.code", ({ first, second }) => {
        expect(judgeDestination({ ...CLEAR, ...second.facts, ...first.facts })).toEqual(first.refusal);
    });
});

describe("householdJoined", () => {
    it.each<[string, number | null, number | null, number | null]>([
        ["a new person", null, 10, 10],
        ["a move to another household", 20, 10, 10],
        ["a move to the same household", 20, 20, null],
        ["a move to a new household", 20, null, null],
    ])("for %s", (_case, from, to, joined) => {
        expect(householdJoined(from, to)).toBe(joined);
    });
});

describe("judgeLeaving", () => {
    it.each<[string, Parameters<typeof judgeLeaving>, ReturnType<typeof judgeLeaving>]>([
        ["someone who isn't a lead", [{ removed: false, reason: "not_lead" }, null], { leadCleared: false, archiveSource: false }],
        ["a lead whose household keeps another", [{ removed: true }, null], { leadCleared: true, archiveSource: false }],
        ["a sole lead alone there", [{ removed: false, reason: "last_lead" }, 1], { leadCleared: true, archiveSource: true }],
        ["a sole lead with others there", [{ removed: false, reason: "last_lead" }, 2], { refusal: "last_lead" }],
        ["a sole lead whose household was not counted", [{ removed: false, reason: "last_lead" }, null], { refusal: "last_lead" }],
        ["the only lead with an email", [{ removed: false, reason: "last_lead_with_email" }, null], { refusal: "last_lead_with_email" }],
    ])("for %s", (_case, args, outcome) => {
        expect(judgeLeaving(...args)).toEqual(outcome);
    });
});
