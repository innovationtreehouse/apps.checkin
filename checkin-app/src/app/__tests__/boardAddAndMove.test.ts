/**
 * @jest-environment node
 *
 * The Board adds someone to a household, or moves someone between two. Both take the same locks and
 * make the same checks in the same order, and each answers a refusal in its own words.
 */
import type { NextRequest } from "next/server";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST as addPOST } from "@/app/api/membership-ops/people/route";
import { POST as movePOST } from "@/app/api/membership-ops/people/[id]/household/route";
import { archiveHouseholdTx } from "@/lib/household/archiveAction";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { addHouseholdLead, removeHouseholdLead } from "@/lib/household/leads";
import { isTreehouseHousehold } from "@/lib/household/treehouseAccount";
import { lockAndFindDeniedHousehold, raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import { findSelfGrantRefusal, recordSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { addPersonToHousehold, moveToHousehold } from "@/lib/person/householdCommands";
import { peopleNamed } from "@/lib/person/sameName";
import { lockBoardRoles } from "@/lib/roles";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn(), logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { person: { findUnique: jest.fn() }, household: { findUnique: jest.fn() }, $transaction: jest.fn() },
}));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/roles", () => ({ ...jest.requireActual("@/lib/roles"), lockBoardRoles: jest.fn() }));
jest.mock("@/lib/membership/householdStatus", () => ({
    ...jest.requireActual("@/lib/membership/householdStatus"),
    lockAndFindDeniedHousehold: jest.fn(),
    raiseDeniedHouseholdActivity: jest.fn(),
}));
jest.mock("@/lib/membership/selfGrantGuard", () => ({
    ...jest.requireActual("@/lib/membership/selfGrantGuard"),
    findSelfGrantRefusal: jest.fn(),
    recordSelfGrantRefusal: jest.fn(),
}));
jest.mock("@/lib/membership/checkGate", () => ({ refreshCheckGates: jest.fn() }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/household/archiveAction", () => ({ archiveHouseholdTx: jest.fn() }));
jest.mock("@/lib/household/archived", () => ({ ...jest.requireActual("@/lib/household/archived"), includeArchivedHouseholds: jest.fn() }));
jest.mock("@/lib/household/leads", () => ({ ...jest.requireActual("@/lib/household/leads"), removeHouseholdLead: jest.fn(), addHouseholdLead: jest.fn() }));
jest.mock("@/lib/household/treehouseAccount", () => ({ ...jest.requireActual("@/lib/household/treehouseAccount"), isTreehouseHousehold: jest.fn() }));
jest.mock("@/lib/person/sameName", () => ({ peopleNamed: jest.fn() }));
jest.mock("@/lib/person/householdCommands", () => ({ addPersonToHousehold: jest.fn(), createPersonInHousehold: jest.fn(), moveToHousehold: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn().mockResolvedValue(null), reconcileHouseholdConflicts: jest.fn() }));

const BOARD = 3;
const MOVER = 5;
const TARGET = 10;
const SOURCE = 20;
const CREATED = 30;

type Step = "board lock" | "denied lock" | "household lock" | "treehouse check" | "own-household check" | "name check" | "lead check" | "rolled back" | "refusal recorded" | "Board alerted";
let steps: Step[];
const did = (step: Step) => { steps.push(step); };

/** The household each thing holds of when the locks are taken, or null for neither. */
type State = Record<"denied" | "archived" | "treehouse" | "own" | "sameName" | "leaderless", number | null>;
let state: State;
/** How many people are in the household a move leaves. */
let sourceMembers: number;

const SELF_GRANT = { actorId: BOARD, affectedEntityId: TARGET, newData: {} };

const tx = {
    person: { count: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
    household: { create: jest.fn() },
    auditLog: { create: jest.fn() },
};

const request = (path: string, body: Record<string, unknown>) =>
    new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }) as unknown as NextRequest;
const add = (body: Record<string, unknown> = {}): Promise<Response> =>
    addPOST(request("/api/membership-ops/people", { name: "Kid One", dob: "2015-01-01", householdId: TARGET, ...body }));
const move = (body: Record<string, unknown> = { householdId: TARGET }): Promise<Response> =>
    movePOST(request(`/api/membership-ops/people/${MOVER}/household`, body), { params: Promise.resolve({ id: String(MOVER) }) });

beforeEach(() => {
    jest.clearAllMocks();
    steps = [];
    state = { denied: null, archived: null, treehouse: null, own: null, sameName: null, leaderless: null };
    sourceMembers = 2;

    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: BOARD, isBoardMember: true } });
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: MOVER, name: "Mover", householdId: SOURCE });
    (prisma.household.findUnique as jest.Mock).mockResolvedValue({ id: TARGET });
    (prisma.$transaction as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => unknown) => {
        try {
            return await fn(tx);
        } catch (e) {
            did("rolled back");
            throw e;
        }
    });

    (lockBoardRoles as jest.Mock).mockImplementation(async () => did("board lock"));
    (lockAndFindDeniedHousehold as jest.Mock).mockImplementation(async (_tx: unknown, ids: number[]) => {
        did("denied lock");
        return ids.find((id) => id === state.denied) ?? null;
    });
    (lockLiveHouseholds as jest.Mock).mockImplementation(async (_tx: unknown, ids: number[]) => {
        did("household lock");
        if (ids.some((id) => id === state.archived)) throw new ArchivedHouseholdError();
    });
    (isTreehouseHousehold as jest.Mock).mockImplementation(async (_tx: unknown, id: number) => { did("treehouse check"); return id === state.treehouse; });
    // The check before the transaction passes, so only the one under the locks can refuse.
    (findSelfGrantRefusal as jest.Mock).mockImplementation(async (db: unknown, _actorId: number, { householdId }: { householdId: number }) => {
        if (db !== tx) return null;
        did("own-household check");
        return householdId === state.own ? SELF_GRANT : null;
    });
    (peopleNamed as jest.Mock).mockImplementation(async (_tx: unknown, _name: string, householdId: number) => {
        did("name check");
        return householdId === state.sameName ? [{ id: 41, name: "Kid One", email: null }, { id: 42, name: "Kid One", email: "kid@example.com" }] : [];
    });
    tx.person.count.mockImplementation(async ({ where }: { where: { householdId: number; isHouseholdLead?: boolean } }) => {
        if (!where.isHouseholdLead) return sourceMembers;
        did("lead check");
        return where.householdId === state.leaderless ? 0 : 1;
    });
    (recordSelfGrantRefusal as jest.Mock).mockImplementation(async () => did("refusal recorded"));
    (raiseDeniedHouseholdActivity as jest.Mock).mockImplementation(async () => did("Board alerted"));

    (addPersonToHousehold as jest.Mock).mockResolvedValue({ id: 500, householdId: TARGET, email: null, name: "Kid One", ageToCome: null });
    (removeHouseholdLead as jest.Mock).mockResolvedValue({ removed: false, reason: "not_lead" });
    (addHouseholdLead as jest.Mock).mockResolvedValue({ created: true });
    (moveToHousehold as jest.Mock).mockResolvedValue(1);
    tx.household.create.mockResolvedValue({ id: CREATED });
    tx.person.findUniqueOrThrow.mockResolvedValue({ id: MOVER, name: "Mover", householdId: TARGET, isHouseholdLead: false });
});

const LOCKS: Step[] = ["board lock", "denied lock", "household lock"];

const expectNothingWritten = () => {
    expect(addPersonToHousehold).not.toHaveBeenCalled();
    expect(removeHouseholdLead).not.toHaveBeenCalled();
    expect(moveToHousehold).not.toHaveBeenCalled();
    expect(tx.household.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
};

describe("the locks and checks", () => {
    it("of an add cover the household joined", async () => {
        expect((await add()).status).toBe(200);

        expect(steps).toEqual([...LOCKS, "treehouse check", "own-household check", "name check", "lead check"]);
        expect(lockAndFindDeniedHousehold).toHaveBeenCalledWith(tx, [TARGET]);
        expect(lockLiveHouseholds).toHaveBeenCalledWith(tx, [TARGET]);
        expect(peopleNamed).toHaveBeenCalledWith(tx, "Kid One", TARGET);
        expect(findSelfGrantRefusal).toHaveBeenLastCalledWith(tx, BOARD, { householdId: TARGET }, { table: "Person", attempted: { householdId: TARGET, name: "Kid One" } });
    });

    it("of an add ask about nobody's name once it is acknowledged", async () => {
        state.sameName = TARGET;

        expect((await add({ acknowledgeSameName: true })).status).toBe(200);

        expect(steps).toEqual([...LOCKS, "treehouse check", "own-household check", "lead check"]);
    });

    it("of a move cover both households, checking the actor against the person first", async () => {
        expect((await move()).status).toBe(200);

        expect(steps).toEqual([...LOCKS, "treehouse check", "own-household check", "own-household check", "lead check"]);
        expect(lockAndFindDeniedHousehold).toHaveBeenCalledWith(tx, [SOURCE, TARGET]);
        expect(lockLiveHouseholds).toHaveBeenCalledWith(tx, [SOURCE, TARGET]);
        const attempt = { table: "Person", attempted: { householdId: TARGET, createNew: false } };
        expect((findSelfGrantRefusal as jest.Mock).mock.calls.filter(([db]) => db === tx)).toEqual([
            [tx, BOARD, { personId: MOVER, householdId: SOURCE }, attempt],
            [tx, BOARD, { householdId: TARGET }, attempt],
        ]);
    });

    it("of a move to a new household cover only the one left", async () => {
        expect((await move({ createNew: true })).status).toBe(200);

        expect(steps).toEqual([...LOCKS, "own-household check"]);
        expect(lockAndFindDeniedHousehold).toHaveBeenCalledWith(tx, [SOURCE]);
        expect(lockLiveHouseholds).toHaveBeenCalledWith(tx, [SOURCE]);
        expect(addHouseholdLead).toHaveBeenCalledWith(tx, CREATED, MOVER);
    });

    it("of a move to the same household leave out whether anyone may join it", async () => {
        state.treehouse = SOURCE;
        state.leaderless = SOURCE;

        expect((await move({ householdId: SOURCE })).status).toBe(200);

        expect(steps).toEqual([...LOCKS, "own-household check", "own-household check"]);
        expect(removeHouseholdLead).not.toHaveBeenCalled();
    });
});

type Answer = { status: number; error: string };
type Case = { title: string; holds: Partial<State>; add: Answer; move: Answer; last: Step };
const both = (status: number, error: string) => ({ add: { status, error }, move: { status, error } });
const CASES: Case[] = [
    {
        title: "a denied household",
        holds: { denied: TARGET, archived: TARGET, treehouse: TARGET, own: TARGET, leaderless: TARGET },
        add: { status: 409, error: "This household has been denied membership, so no one can be added to it." },
        move: { status: 409, error: "This household has been denied membership, so no one can be moved into or out of it." },
        last: "denied lock",
    },
    {
        title: "an archived household",
        holds: { archived: TARGET, treehouse: TARGET, own: TARGET, leaderless: TARGET },
        ...both(409, "This household is archived, so nothing about it can change. The Board can unarchive it."),
        last: "household lock",
    },
    {
        title: "a Treehouse account's household",
        holds: { treehouse: TARGET, own: TARGET, sameName: TARGET, leaderless: TARGET },
        ...both(409, "This household belongs to a Treehouse account, which is not a Treehouse Member household. Nobody can be added, moved or merged into it."),
        last: "treehouse check",
    },
    {
        title: "the actor's own household",
        holds: { own: TARGET, sameName: TARGET, leaderless: TARGET },
        add: { status: 403, error: "You cannot add someone to your own household — someone outside your household must." },
        move: { status: 403, error: "You cannot move someone out of or into your own household — someone outside your household must." },
        last: "own-household check",
    },
    {
        title: "a household with no lead",
        holds: { leaderless: TARGET },
        add: { status: 409, error: "That household has no lead, so no one can be added to it. Choose a household that has a lead, or add this person in a household of their own." },
        move: { status: 409, error: "That household has no lead, so no one can be moved into it. Choose a household that has a lead, or move this person into a new household of their own." },
        last: "lead check",
    },
];
const SENDERS = { add: () => add(), move: () => move() };
const WHICH = ["add", "move"] as const;

describe.each(CASES)("$title", ({ holds, last, ...answers }) => {
    it.each(WHICH)("refuses the %s ahead of later checks, writing nothing", async (which) => {
        Object.assign(state, holds);

        const res = await SENDERS[which]();

        expect(res.status).toBe(answers[which].status);
        expect(await res.json()).toEqual({ error: answers[which].error });
        expect(steps[steps.indexOf("rolled back") - 1]).toBe(last);
        expectNothingWritten();
    });
});

it("refuses a move out of the actor's own household, writing nothing", async () => {
    state.own = SOURCE;

    const res = await move();

    expect(res.status).toBe(403);
    expect(steps).toEqual([...LOCKS, "treehouse check", "own-household check", "rolled back", "refusal recorded"]);
    expectNothingWritten();
});

describe("what follows a refusal", () => {
    it.each(WHICH)("records an own-household %s on the root client after the rollback", async (which) => {
        state.own = TARGET;

        await SENDERS[which]();

        expect(steps.slice(-2)).toEqual(["rolled back", "refusal recorded"]);
        const { calls } = (recordSelfGrantRefusal as jest.Mock).mock;
        expect(calls).toHaveLength(1);
        expect(calls[0][0]).toBe(prisma);
        expect(calls[0][1]).toEqual(SELF_GRANT);
    });

    it("alerts the Board to an add to a denied household after the rollback", async () => {
        state.denied = TARGET;

        await add();

        expect(steps.slice(-2)).toEqual(["rolled back", "Board alerted"]);
        expect((raiseDeniedHouseholdActivity as jest.Mock).mock.calls).toEqual([[{ householdId: TARGET, what: "participant add refused" }]]);
    });

    it.each([["left", SOURCE], ["joined", TARGET]])("alerts the Board to a move when the household %s is denied, naming it", async (_which, denied) => {
        state.denied = denied;

        await move();

        expect(steps.slice(-2)).toEqual(["rolled back", "Board alerted"]);
        expect((raiseDeniedHouseholdActivity as jest.Mock).mock.calls).toEqual([[{ householdId: denied, personId: MOVER, what: "household reassign refused" }]]);
    });
});

it("asks before adding someone whose name is in the household, naming who has it", async () => {
    Object.assign(state, { sameName: TARGET, leaderless: TARGET });

    const res = await add();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
        error: "Already in this household with this name: Kid One (#41); Kid One (#42, kid@example.com). Add a new person only if this is someone else.",
        code: SAME_NAME_CODE,
    });
    expectNothingWritten();
});

describe("moving a household's last lead", () => {
    it("archives the household when they are alone in it", async () => {
        (removeHouseholdLead as jest.Mock).mockResolvedValue({ removed: false, reason: "last_lead" });
        sourceMembers = 1;

        expect((await move()).status).toBe(200);

        expect(archiveHouseholdTx).toHaveBeenCalledWith(tx, SOURCE, BOARD);
        expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
            oldData: { householdId: SOURCE, isHouseholdLead: true },
            newData: { householdId: TARGET, isHouseholdLead: false, createNew: false },
        });
    });

    it.each([
        ["others live there", "last_lead", "This person is the household's only lead. Make someone else a lead first, then move them."],
        ["they are the only lead with an email", "last_lead_with_email", "This household needs at least one lead with an email on file. Add an email to another lead first."],
    ])("is refused when %s", async (_why, reason, error) => {
        (removeHouseholdLead as jest.Mock).mockResolvedValue({ removed: false, reason });

        const res = await move();

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(error);
        expect(moveToHousehold).not.toHaveBeenCalled();
        expect(archiveHouseholdTx).not.toHaveBeenCalled();
    });
});
