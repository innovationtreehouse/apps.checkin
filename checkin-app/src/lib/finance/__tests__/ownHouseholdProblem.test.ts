/**
 * @jest-environment node
 *
 * Who a payment problem is about, and whether that is the viewer or their household.
 */
const people = new Map<number, { id: number; householdId: number | null; email: string | null }>();
const merges = new Map<number, number>();
const auditCreate = jest.fn();
/** Prisma throws on an id past int4 instead of matching nothing. */
const assertInt4 = (ids: number[]) => {
    if (ids.some((id) => Math.abs(id) > 2147483647)) throw new Error("Unable to fit integer value into an INT4");
};
const personFindUnique = jest.fn(async ({ where }: { where: { id: number } }) => {
    assertInt4([where.id]);
    return people.get(where.id) ?? null;
});
const personFindMany = jest.fn(async ({ where }: { where: { id?: { in: number[] }; householdId?: number } }) => {
    assertInt4(where.id?.in ?? []);
    return [...people.values()].filter((p) => (where.id ? where.id.in.includes(p.id) : p.householdId === where.householdId));
});
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: {
            findUnique: (a: Parameters<typeof personFindUnique>[0]) => personFindUnique(a),
            findMany: (a: Parameters<typeof personFindMany>[0]) => personFindMany(a),
        },
        personMerge: {
            findUnique: async ({ where }: { where: { fromId: number } }) =>
                merges.has(where.fromId) ? { toId: merges.get(where.fromId) } : null,
        },
        auditLog: { create: (...a: unknown[]) => auditCreate(...a) },
    },
}));

import { ownHouseholdCheck, type ProblemRecords } from "../ownHouseholdProblem";

const VIEWER = 7;
const SPOUSE = 21;
const OUTSIDER = 20;
const MERGED_INTO_SPOUSE = 30;
const OWN_HOUSEHOLD = 2;
const OTHER_HOUSEHOLD = 9;

const none: ProblemRecords = { personId: null, process: null, order: null };
const order = (customerEmail: string | null, accountIds?: string): ProblemRecords["order"] => ({
    customerEmail,
    noteAttributes: accountIds === undefined ? null : [{ key: "CheckMeIn_Account_ID", value: accountIds }],
});

async function ownHousehold(problem: Partial<ProblemRecords>, viewerId = VIEWER) {
    const full = { ...none, ...problem };
    return (await (await ownHouseholdCheck(viewerId, [full]))(full)).ownHousehold;
}

beforeEach(() => {
    jest.clearAllMocks();
    people.clear();
    merges.clear();
    for (const [id, householdId, email] of [
        [VIEWER, OWN_HOUSEHOLD, "me@example.com"],
        [SPOUSE, OWN_HOUSEHOLD, "spouse@example.com"],
        [OUTSIDER, OTHER_HOUSEHOLD, "other@example.com"],
    ] as const) people.set(id, { id, householdId, email });
    merges.set(MERGED_INTO_SPOUSE, SPOUSE);
});

afterEach(() => expect(auditCreate).not.toHaveBeenCalled());

describe("ownHouseholdCheck", () => {
    it.each<[string, Partial<ProblemRecords>]>([
        ["its person is the viewer", { personId: VIEWER }],
        ["its person is in the viewer's household", { personId: SPOUSE }],
        ["its membership process is the household's", { process: { orgMembership: { householdId: OWN_HOUSEHOLD }, subjectPersonId: null } }],
        ["its background-check subject is in the household", { process: { orgMembership: null, subjectPersonId: SPOUSE } }],
        ["the order's payer is in the household", { order: order("Spouse@Example.com") }],
        ["one of the people the order names is in the household", { personId: OUTSIDER, order: order("other@example.com", "20, 21") }],
        ["its person was merged into someone in the household", { personId: MERGED_INTO_SPOUSE }],
        ["the order names a person merged into someone in the household", { order: order(null, "30") }],
        ["the order names a number too large for an id beside someone in the household", { order: order(null, "2147483648, 21") }],
        ["its person matches and the order can't be read", { personId: SPOUSE, order: "unreadable" }],
        ["its process matches and the order can't be read", { process: { orgMembership: { householdId: OWN_HOUSEHOLD }, subjectPersonId: null }, order: "unreadable" }],
    ])("is true when %s", async (_label, problem) => {
        expect(await ownHousehold(problem)).toBe(true);
    });

    it.each<[string, Partial<ProblemRecords>]>([
        ["everyone it is about is outside the household", {
            personId: OUTSIDER,
            process: { orgMembership: { householdId: OTHER_HOUSEHOLD }, subjectPersonId: OUTSIDER },
            order: order("other@example.com", "20"),
        }],
        ["the mirror doesn't hold its order and nothing else matches", { personId: OUTSIDER, order: null }],
        ["it is about nobody", {}],
        ["its person names no record and no merge", { personId: 99 }],
        ["the order names only a number too large for an id", { personId: OUTSIDER, order: order("other@example.com", "2147483648") }],
    ])("is false when %s", async (_label, problem) => {
        expect(await ownHousehold(problem)).toBe(false);
    });

    it("is null when the order can't be read and nothing else matches", async () => {
        expect(await ownHousehold({ personId: OUTSIDER, order: "unreadable" })).toBeNull();
    });

    it("is true for a viewer with no household", async () => {
        people.set(8, { id: 8, householdId: null, email: null });
        expect(await ownHousehold({ personId: OUTSIDER }, 8)).toBe(true);
    });

    it("gives the refusal to record, naming what was attempted", async () => {
        const problem = { ...none, personId: SPOUSE };
        const check = await ownHouseholdCheck(VIEWER, [problem], { action: "claim" });
        expect((await check(problem)).refusal).toEqual({
            actorId: VIEWER,
            affectedEntityId: SPOUSE,
            newData: { reason: "own_household", table: "PaymentException", subject: { personId: SPOUSE, householdId: OWN_HOUSEHOLD }, attempted: { action: "claim" } },
        });
    });

    it("reads the viewer, the people and the household's emails once for a whole list", async () => {
        const problems = [OUTSIDER, SPOUSE, OUTSIDER].map((personId) => ({ ...none, personId, order: order("other@example.com") }));
        const check = await ownHouseholdCheck(VIEWER, problems);
        expect((await Promise.all(problems.map(check))).map((r) => r.ownHousehold)).toEqual([false, true, false]);
        expect(personFindUnique).toHaveBeenCalledTimes(1);
        expect(personFindMany).toHaveBeenCalledTimes(2);
    });
});
