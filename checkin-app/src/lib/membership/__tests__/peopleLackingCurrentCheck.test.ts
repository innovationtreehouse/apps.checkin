/**
 * @jest-environment node
 *
 * The batch answer matches lacksCurrentCheck for each person asked about, goes by
 * the check date alone, and its query count does not grow with the number of people.
 */
import type { DbClient, TxClient } from "@/lib/db-client";
import { countLapsedChecks } from "@/lib/programs/copy";
import prisma from "@/lib/prisma";
import { SENT_BACK_AUDIT } from "@/test-helpers/undecidedRejection";
import { gatePositionCheck, lacksCurrentCheck, peopleLackingCurrentCheck } from "../positionCheck";
import { CHECK_ACKNOWLEDGEMENT_CODE } from "../positionCheckCode";
import { checkStanding, loadCheckReviews } from "../checkRejections";
import { checkValidFor } from "../checkStanding";

jest.mock("../checkStanding", () => ({ ...jest.requireActual("../checkStanding"), checkValidFor: jest.fn() }));

const TODAY = new Date("2026-10-27T00:00:00Z");
const ADULT = new Date("1980-01-01T00:00:00Z");
const THRESHOLD = new Date("2025-01-01T00:00:00Z");
const VALID = new Date("2026-01-01T00:00:00Z");
const BLOCKED_VALID_DATE = 8;
const SENT_BACK_VALID_DATE = 9;
const BLOCKED_OLD_DATE = 10;
const PEOPLE = [
    { id: 1, dateOfBirth: ADULT, lastBackgroundCheck: new Date("2026-01-01T00:00:00Z") },
    { id: 2, dateOfBirth: ADULT, lastBackgroundCheck: new Date("2020-01-01T00:00:00Z") },
    { id: 3, dateOfBirth: ADULT, lastBackgroundCheck: null },
    { id: 4, dateOfBirth: new Date("2012-01-01T00:00:00Z"), lastBackgroundCheck: null },
    { id: 5, dateOfBirth: null, lastBackgroundCheck: null },
    { id: 6, dateOfBirth: null, ageToCome: "CHILD", lastBackgroundCheck: null },
    { id: 7, dateOfBirth: null, ageToCome: "ADULT", lastBackgroundCheck: null },
    { id: BLOCKED_VALID_DATE, dateOfBirth: ADULT, lastBackgroundCheck: VALID },
    { id: SENT_BACK_VALID_DATE, dateOfBirth: ADULT, lastBackgroundCheck: VALID },
    { id: BLOCKED_OLD_DATE, dateOfBirth: ADULT, lastBackgroundCheck: new Date("2020-01-01T00:00:00Z") },
];
const REVIEWS = [
    { id: 81, subjectPersonId: BLOCKED_VALID_DATE, status: "BLOCKED", bgConsentAt: TODAY },
    { id: 91, subjectPersonId: SENT_BACK_VALID_DATE, status: "PENDING_BG_REVIEW", bgConsentAt: TODAY },
    { id: 101, subjectPersonId: BLOCKED_OLD_DATE, status: "BLOCKED", bgConsentAt: TODAY },
];
const MISSING = 99;

const person = {
    findMany: jest.fn(async ({ where }: { where: { id: { in: number[] } } }) => PEOPLE.filter(p => where.id.in.includes(p.id))),
    findUnique: jest.fn(async ({ where }: { where: { id: number } }) => PEOPLE.find(p => p.id === where.id) ?? null),
};
const orgMembershipProcess = {
    findMany: jest.fn(async ({ where }: { where: { subjectPersonId: { in: number[] } } }) => REVIEWS.filter(r => where.subjectPersonId.in.includes(r.subjectPersonId))),
};
const auditLog = { findMany: jest.fn(async () => [{ affectedEntityId: 91, ...SENT_BACK_AUDIT }]), create: jest.fn(async () => ({ id: 1 })) };
const boardSettings = { findUnique: jest.fn(async () => null) };
const db = { person, orgMembershipProcess, auditLog, boardSettings } as unknown as DbClient;

beforeEach(() => {
    jest.clearAllMocks();
    (checkValidFor as jest.Mock).mockResolvedValue(THRESHOLD);
});

it("names lapsed, never-checked and unknown-age people, not a youth, a recorded child, a current or a missing person", async () => {
    const ids = [...PEOPLE.map(p => p.id), MISSING];
    const lacking = await peopleLackingCurrentCheck(db, ids, TODAY);
    expect([...lacking].sort((a, b) => a - b)).toEqual([2, 3, 5, 7, BLOCKED_OLD_DATE]);
    for (const id of ids) expect(await lacksCurrentCheck(db, id, TODAY)).toBe(lacking.has(id));
});

it("reads each table once for everyone, and nothing for nobody", async () => {
    await peopleLackingCurrentCheck(db, PEOPLE.map(p => p.id), TODAY);
    for (const read of [person.findMany, boardSettings.findUnique]) expect(read).toHaveBeenCalledTimes(1);
    jest.clearAllMocks();
    expect((await peopleLackingCurrentCheck(db, [], TODAY)).size).toBe(0);
    expect(person.findMany).not.toHaveBeenCalled();
});

it("counts everyone as lacking a check while there is no threshold", async () => {
    (checkValidFor as jest.Mock).mockResolvedValue(null);
    expect((await peopleLackingCurrentCheck(db, [1, BLOCKED_VALID_DATE], TODAY)).size).toBe(2);
});

describe.each([
    ["a blocked review", BLOCKED_VALID_DATE],
    ["a review sent back", SENT_BACK_VALID_DATE],
])("a valid check date with an undecided rejection: %s", (_rejection, personId) => {
    it("is disputed, so the cases below exercise a real rejection", async () => {
        const reviews = (await loadCheckReviews(db, [personId])).get(personId) ?? [];
        expect(checkStanding(VALID, reviews, THRESHOLD)).toBe("DISPUTED");
    });

    it("lacks nothing, and no review is read to say so", async () => {
        expect(await lacksCurrentCheck(db, personId, TODAY)).toBe(false);
        expect((await peopleLackingCurrentCheck(db, [personId], TODAY)).size).toBe(0);
        expect(orgMembershipProcess.findMany).not.toHaveBeenCalled();
        expect(auditLog.findMany).not.toHaveBeenCalled();
    });

    it.each([false, true])("passes the gate with no warning and no acknowledgement row, acknowledged: %s", async (acknowledged) => {
        await expect(gatePositionCheck(db as unknown as TxClient, { personId, position: "KEYHOLDER", actorId: 3, acknowledged, today: TODAY })).resolves.toBeNull();
        expect(auditLog.create).not.toHaveBeenCalled();
    });

    it("is not counted in a program copy, where an old check is", async () => {
        Object.assign(prisma.person, person);
        Object.assign(prisma.orgMembershipProcess, orgMembershipProcess);
        Object.assign(prisma.auditLog, auditLog);
        Object.assign(prisma.boardSettings, boardSettings);
        expect(await countLapsedChecks([personId, 2].map(id => ({ personId: id, isCore: false })), TODAY)).toBe(1);
    });
});

it.each([["no review", 2], ["a blocked review", BLOCKED_OLD_DATE]])("still warns about an old check with %s", async (_review, personId) => {
    await expect(gatePositionCheck(db as unknown as TxClient, { personId, position: "KEYHOLDER", actorId: 3, acknowledged: false, today: TODAY }))
        .rejects.toMatchObject({ status: 409, code: CHECK_ACKNOWLEDGEMENT_CODE });
});
