/**
 * @jest-environment node
 *
 * The batch answer matches lacksCurrentCheck for each person asked about, and
 * its query count does not grow with the number of people.
 */
import type { DbClient } from "@/lib/db-client";
import { lacksCurrentCheck, peopleLackingCurrentCheck } from "../positionCheck";
import { checkValidFor } from "../checkStanding";

jest.mock("../checkStanding", () => ({ ...jest.requireActual("../checkStanding"), checkValidFor: jest.fn() }));

const TODAY = new Date("2026-10-27T00:00:00Z");
const ADULT = new Date("1980-01-01T00:00:00Z");
const PEOPLE = [
    { id: 1, dateOfBirth: ADULT, lastBackgroundCheck: new Date("2026-01-01T00:00:00Z") },
    { id: 2, dateOfBirth: ADULT, lastBackgroundCheck: new Date("2020-01-01T00:00:00Z") },
    { id: 3, dateOfBirth: ADULT, lastBackgroundCheck: null },
    { id: 4, dateOfBirth: new Date("2012-01-01T00:00:00Z"), lastBackgroundCheck: null },
    { id: 5, dateOfBirth: null, lastBackgroundCheck: null },
    { id: 6, dateOfBirth: null, ageToCome: "CHILD", lastBackgroundCheck: null },
    { id: 7, dateOfBirth: null, ageToCome: "ADULT", lastBackgroundCheck: null },
];
const MISSING = 99;

const person = {
    findMany: jest.fn(async ({ where }: { where: { id: { in: number[] } } }) => PEOPLE.filter(p => where.id.in.includes(p.id))),
    findUnique: jest.fn(async ({ where }: { where: { id: number } }) => PEOPLE.find(p => p.id === where.id) ?? null),
};
const orgMembershipProcess = { findMany: jest.fn(async () => []) };
const boardSettings = { findUnique: jest.fn(async () => null) };
const db = { person, orgMembershipProcess, boardSettings } as unknown as DbClient;

beforeEach(() => {
    jest.clearAllMocks();
    (checkValidFor as jest.Mock).mockResolvedValue(new Date("2025-01-01T00:00:00Z"));
});

it("names lapsed, never-checked and unknown-age people, not a youth, a recorded child, a current or a missing person", async () => {
    const ids = [...PEOPLE.map(p => p.id), MISSING];
    const lacking = await peopleLackingCurrentCheck(db, ids, TODAY);
    expect([...lacking].sort()).toEqual([2, 3, 5, 7]);
    for (const id of ids) expect(await lacksCurrentCheck(db, id, TODAY)).toBe(lacking.has(id));
});

it("reads each table once for everyone, and nothing for nobody", async () => {
    await peopleLackingCurrentCheck(db, PEOPLE.map(p => p.id), TODAY);
    for (const read of [person.findMany, orgMembershipProcess.findMany, boardSettings.findUnique]) expect(read).toHaveBeenCalledTimes(1);
    jest.clearAllMocks();
    expect((await peopleLackingCurrentCheck(db, [], TODAY)).size).toBe(0);
    expect(person.findMany).not.toHaveBeenCalled();
});
