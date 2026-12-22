/**
 * @jest-environment node
 *
 * Node, not jsdom: execute.ts reaches @aws-sdk/client-s3 (via keyVolunteer.ts ->
 * agreementDocument), whose browser build jest cannot transform.
 */
import prisma from "@/lib/prisma";
import type { AuthenticatedUser } from "@/types/auth";
import { executeMerge, type MergePlan } from "../execute";
import type { KeepSubject, MergeSubject } from "../plan";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { $transaction: jest.fn() } }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/membership/settleHouseholdBg", () => ({ settleAfterEvent: jest.fn() }));
jest.mock("@/lib/membership/householdStatus", () => ({ lockAndFindDeniedHousehold: jest.fn() }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/getFullAttendance", () => ({ invalidateAttendanceCache: jest.fn() }));
jest.mock("@/lib/roles", () => ({ ...jest.requireActual("@/lib/roles"), lockBoardRoles: jest.fn(), trustStatus: jest.fn(async () => ({ isTrusted: false })) }));

const KEEP_ID = 1;
const MERGE_ID = 2;
const HOUSEHOLD_ID = 10;
const ACTOR_ID = 99;
const ACTOR_HOUSEHOLD_ID = 20;
const SHARED_PROGRAM = 7;
const SOLO_PROGRAM = 8;

type Call = { model: string; method: string; args: unknown };

function subject(id: number, overrides: Record<string, unknown> = {}) {
    return {
        id,
        name: "Sam Rivera",
        email: null,
        googleId: null,
        emailVerified: null,
        phone: null,
        image: null,
        dateOfBirth: null,
        isDeclaredAdult: false,
        ageToCome: null,
        lastBackgroundCheck: null,
        lastWaiverSign: null,
        householdId: HOUSEHOLD_ID,
        isHouseholdLead: id === KEEP_ID,
        household: { id: HOUSEHOLD_ID, orgMembership: null, householdMembers: [] },
        programParticipants: [],
        programVolunteers: [],
        rsvps: [],
        toolStatuses: [],
        bgAttestations: [],
        bgAttestationsAsSubject: [],
        corporationLeads: [],
        corporationMembers: [],
        roles: [],
        ...overrides,
    };
}

/** Program administrator rows by person, as the transaction reads them. */
const ADMINISTERS = new Map<number, number[]>([
    [KEEP_ID, [SHARED_PROGRAM]],
    [MERGE_ID, [SHARED_PROGRAM, SOLO_PROGRAM]],
]);

/** Counts the transaction's updateMany calls return, by model and repointed column. */
const REPOINTED: Record<string, number> = { "programParticipant.reservedById": 3, "reservationNotice.personId": 2 };

/** Seats store orders spent on the merged-away record. */
const SEATED_AT = new Date("2026-06-01T00:00:00Z");
const MERGED_SEATS = [
    { shopifyOrderId: "1001", programId: SHARED_PROGRAM, seatedAt: SEATED_AT },
    { shopifyOrderId: "1002", programId: SOLO_PROGRAM, seatedAt: SEATED_AT },
];

/** A transaction client whose relations are empty except the Person rows and the rows above; records every call. */
function tx(people: Map<number, ReturnType<typeof subject>>, calls: Call[]) {
    const model = (name: string) => new Proxy({}, {
        get: (_t, method: string) => jest.fn(async (args?: { where?: Record<string, unknown> }) => {
            calls.push({ model: name, method, args });
            const where = args?.where ?? {};
            if (name === "person" && method === "findUnique") return people.get(Number(where.id ?? -1)) ?? null;
            if (name === "programAdministrator" && method === "findMany") {
                return (ADMINISTERS.get(Number(where.personId)) ?? []).map(programId => ({ programId }));
            }
            if (name === "programOrderSeat" && method === "findMany") return MERGED_SEATS;
            if (name === "programOrderSeat" && method === "deleteMany") return { count: MERGED_SEATS.length };
            if (method === "findMany") return [];
            if (method === "findFirst" || method === "findUnique") return null;
            if (method === "count") return 0;
            if (method === "updateMany") return { count: REPOINTED[`${name}.${Object.keys(where)[0]}`] ?? 0 };
            if (method.endsWith("Many")) return { count: 0 };
            return { id: 1 };
        }),
    });
    return new Proxy({}, {
        get: (_t, key: string) => {
            if (key === "$queryRaw") return jest.fn(async () => [{ id: KEEP_ID }, { id: MERGE_ID }]);
            if (key === "$executeRaw") return jest.fn(async () => 0);
            return model(key);
        },
    });
}

async function runMerge(): Promise<Call[]> {
    const calls: Call[] = [];
    const keep = subject(KEEP_ID);
    const merge = subject(MERGE_ID);
    const client = tx(new Map([[KEEP_ID, keep], [MERGE_ID, merge], [ACTOR_ID, subject(ACTOR_ID, { householdId: ACTOR_HOUSEHOLD_ID })]]), calls);
    jest.mocked(prisma.$transaction).mockImplementation(((fn: (c: unknown) => Promise<unknown>) => fn(client)) as unknown as typeof prisma.$transaction);
    const plan: MergePlan = {
        keep: keep as unknown as KeepSubject,
        merge: merge as unknown as MergeSubject,
        choices: {},
        emailChangeReason: "",
    };
    const actor = { id: ACTOR_ID, isBoardMember: true, isSysadmin: true } as unknown as AuthenticatedUser;
    await executeMerge(plan, actor);
    return calls;
}

function moved(calls: Call[]): Record<string, unknown> {
    const audit = calls.find(c => c.model === "auditLog" && c.method === "create"
        && (c.args as { data: { tableName: string } }).data.tableName === "Person");
    return (audit?.args as { data: { newData: { moved: Record<string, unknown> } } }).data.newData.moved;
}

describe("executeMerge program reservations and administrators", () => {
    it("moves an administered program to the keeper and drops the duplicate of one the keeper already administers", async () => {
        const calls = await runMerge();
        const adminWrites = calls.filter(c => c.model === "programAdministrator" && (c.method === "update" || c.method === "delete"));
        expect(adminWrites).toEqual([
            { model: "programAdministrator", method: "delete", args: { where: { programId_personId: { programId: SHARED_PROGRAM, personId: MERGE_ID } } } },
            { model: "programAdministrator", method: "update", args: { where: { programId_personId: { programId: SOLO_PROGRAM, personId: MERGE_ID } }, data: { personId: KEEP_ID } } },
        ]);
        expect(moved(calls).programAdministrators).toEqual({ migrated: 1, deduped: 1 });
    });

    it("repoints who reserved a place and the queued reservation notices to the keeper", async () => {
        const calls = await runMerge();
        expect(calls).toContainEqual({ model: "programParticipant", method: "updateMany", args: { where: { reservedById: MERGE_ID }, data: { reservedById: KEEP_ID } } });
        expect(calls).toContainEqual({ model: "reservationNotice", method: "updateMany", args: { where: { personId: MERGE_ID }, data: { personId: KEEP_ID } } });
        expect(moved(calls)).toEqual(expect.objectContaining({ placesReserved: 3, reservationNotices: 2 }));
    });

    it("gives the keeper the seats orders spent on the merged-away record, keeping a seat the keeper already holds once", async () => {
        const calls = await runMerge();
        const seatWrites = calls.filter(c => c.model === "programOrderSeat" && c.method !== "findMany");
        expect(seatWrites).toEqual([
            { model: "programOrderSeat", method: "createMany", args: { data: MERGED_SEATS.map(s => ({ ...s, personId: KEEP_ID })), skipDuplicates: true } },
            { model: "programOrderSeat", method: "deleteMany", args: { where: { personId: MERGE_ID } } },
        ]);
        expect(moved(calls)).toEqual(expect.objectContaining({ orderSeats: 2 }));
        const deleteAt = calls.findIndex(c => c.model === "person" && c.method === "delete");
        expect(deleteAt).toBeGreaterThan(calls.findIndex(c => c.model === "programOrderSeat" && c.method === "deleteMany"));
    });

    it("moves every reference before deleting the merged-away person", async () => {
        const calls = await runMerge();
        const deleteAt = calls.findIndex(c => c.model === "person" && c.method === "delete");
        const lastMove = Math.max(
            calls.findIndex(c => c.model === "reservationNotice" && c.method === "updateMany"),
            calls.findIndex(c => c.model === "programParticipant" && c.method === "updateMany"),
            calls.map(c => c.model).lastIndexOf("programAdministrator"),
        );
        expect(lastMove).toBeGreaterThan(-1);
        expect(deleteAt).toBeGreaterThan(lastMove);
    });
});
