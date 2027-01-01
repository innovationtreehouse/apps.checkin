/**
 * @jest-environment node
 *
 * A household lead, the Board and the membership form each add a person to an existing household.
 * All of them refuse the same cases, each in its own words and order, and all of them drop mail
 * aliases for the new address and recheck the household's emergency contacts.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/household/route";
import { POST } from "@/app/api/membership-ops/people/route";
import { ORG_DOMAIN } from "@/lib/config";
import { reconcileAndWarn } from "@/lib/emergencyContacts/service";
import { ARCHIVED_HOUSEHOLD_REFUSAL, ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { householdLeadship } from "@/lib/household/leads";
import { TREEHOUSE_HOUSEHOLD_REFUSAL, TREEHOUSE_SIGN_IN_REFUSAL } from "@/lib/household/treehouseAccount";
import { type IntakeSaveInput, saveIntake } from "@/lib/membership/intake";
import { intakeErrorResponse } from "@/lib/membership/intakeResponse";
import { findSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { InvalidDobError } from "@/lib/person/adultDob";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { mintPersonId } from "@/lib/person/mintId";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn(), logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        volunteerDesignation: { findMany: jest.fn().mockResolvedValue([]) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
        orgMembershipProcess: { findFirst: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(),
    },
}));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/roles", () => ({ ...jest.requireActual("@/lib/roles"), lockBoardRoles: jest.fn() }));
jest.mock("@/lib/membership/householdStatus", () => ({ ...jest.requireActual("@/lib/membership/householdStatus"), lockAndFindDeniedHousehold: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({
    ...jest.requireActual("@/lib/membership/selfGrantGuard"),
    findSelfGrantRefusal: jest.fn().mockResolvedValue(null),
    recordSelfGrantRefusal: jest.fn(),
}));
jest.mock("@/lib/membership/boardAlerts", () => ({ ...jest.requireActual("@/lib/membership/boardAlerts"), notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/membership/checkStarted", () => ({ getOwnBackgroundCheck: jest.fn() }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/household/leads", () => ({ ...jest.requireActual("@/lib/household/leads"), householdLeadship: jest.fn(), addHouseholdLead: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ ...jest.requireActual("@/lib/emergencyContacts/service"), reconcileAndWarn: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/person/mintId", () => ({ mintPersonId: jest.fn().mockResolvedValue(500) }));

const HOUSEHOLD = 10;
const LEAD = 1;
const BOARD = 3;
const STAFF_ADDRESS = `front-desk@${ORG_DOMAIN}`;

const lead = { id: LEAD, householdId: HOUSEHOLD, name: "Lead", email: "lead@example.com", isHouseholdLead: true, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, allergies: null };
/** The addresses held in the household, as the Treehouse household check reads them. */
let householdEmails: string[];

const tx = {
    person: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), create: jest.fn() },
    auditLog: { create: jest.fn() },
};

type NewPerson = { name: string; email?: string; dob: string };
const NEW_PERSON: NewPerson = { name: "New Person", dob: "1990-01-01" };

function request(method: string, path: string, body: Record<string, unknown>) {
    return new Request(`http://localhost${path}`, { method, body: JSON.stringify(body) }) as unknown as NextRequest;
}

const signIn = (user: Record<string, unknown>) => (getServerSession as jest.Mock).mockResolvedValue({ user });

function leadAdds({ name, email, dob }: NewPerson): Promise<Response> {
    signIn({ id: LEAD, householdId: HOUSEHOLD, email: lead.email });
    return PATCH(request("PATCH", "/api/household", { memberName: name, memberEmail: email, memberDob: dob }));
}

function boardAdds(person: NewPerson): Promise<Response> {
    signIn({ id: BOARD, isBoardMember: true });
    return POST(request("POST", "/api/membership-ops/people", { ...person, householdId: HOUSEHOLD }));
}

/** Saves the form and answers as its routes do. */
async function saveForm(input: IntakeSaveInput): Promise<Response> {
    try {
        await saveIntake(LEAD, input);
        return NextResponse.json({});
    } catch (e) {
        return intakeErrorResponse(e, "test");
    }
}

const CALLERS = {
    "a household lead": leadAdds,
    "the Board": boardAdds,
    "the form's second guardian": (person: NewPerson) => saveForm({ secondaryParent: person }),
    "the form's child": (person: NewPerson) => saveForm({ children: [person] }),
};
type CallerName = keyof typeof CALLERS;
const CALLER_NAMES = Object.keys(CALLERS) as CallerName[];

beforeEach(() => {
    jest.clearAllMocks();
    householdEmails = [lead.email];
    (prisma.$transaction as jest.Mock).mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    // The form loads its caller by id; the Board's look-up of the new person's address finds nobody.
    (prisma.person.findUnique as jest.Mock).mockImplementation(async ({ where }: { where: { id?: number } }) =>
        where.id === LEAD ? { ...lead, household: { householdMembers: [lead], orgMembership: null, emergencyContacts: [] } } : null);
    (householdLeadship as jest.Mock).mockResolvedValue({ householdId: HOUSEHOLD, isLead: true });
    tx.person.findFirst.mockResolvedValue({ id: LEAD });
    // Reset, so an answer a refused add never read cannot reach the next test.
    jest.mocked(findSelfGrantRefusal).mockReset().mockResolvedValue(null);
    tx.person.count.mockReset().mockResolvedValue(1);
    tx.person.findMany.mockImplementation(async ({ select }: { select: { email?: boolean } }) => (select.email ? householdEmails.map((email) => ({ email })) : [lead]));
    tx.person.create.mockImplementation(async ({ data }: { data: { id: number; householdId: number; name: string; email?: string } }) =>
        ({ id: data.id, householdId: data.householdId, email: data.email ?? null, name: data.name }));
});

type Refusal = { status: number; error: string; fields?: string[] };
const householdRefusal: Refusal = { status: 409, error: TREEHOUSE_HOUSEHOLD_REFUSAL };
const signInRefusal = (fields?: string[]): Refusal => ({ status: 409, error: TREEHOUSE_SIGN_IN_REFUSAL, fields });
const dateRefusal: Refusal = { status: 400, error: new InvalidDobError().message };
const archivedRefusal: Refusal = { status: 409, error: ARCHIVED_HOUSEHOLD_REFUSAL };

type Case = { title: string; treehouseHousehold?: boolean; archived?: boolean; person: Partial<NewPerson>; refusals: Record<CallerName, Refusal> };
const CASES: Case[] = [
    {
        title: "a Treehouse account's household",
        treehouseHousehold: true,
        person: { email: "new@example.com" },
        refusals: { "a household lead": householdRefusal, "the Board": householdRefusal, "the form's second guardian": householdRefusal, "the form's child": householdRefusal },
    },
    {
        title: "a Treehouse sign-in",
        person: { email: STAFF_ADDRESS },
        refusals: {
            "a household lead": signInRefusal(),
            "the Board": signInRefusal(["email"]),
            "the form's second guardian": signInRefusal(["secondaryParent"]),
            "the form's child": signInRefusal(["children"]),
        },
    },
    {
        title: "a Treehouse sign-in for a Treehouse account's household",
        treehouseHousehold: true,
        person: { email: STAFF_ADDRESS },
        refusals: {
            "a household lead": signInRefusal(),
            "the Board": signInRefusal(["email"]),
            "the form's second guardian": householdRefusal,
            "the form's child": householdRefusal,
        },
    },
    {
        title: "an unreadable date of birth",
        person: { email: "new@example.com", dob: "not-a-date" },
        refusals: { "a household lead": dateRefusal, "the Board": dateRefusal, "the form's second guardian": dateRefusal, "the form's child": dateRefusal },
    },
    {
        title: "an unreadable date of birth for a Treehouse account's household",
        treehouseHousehold: true,
        person: { dob: "not-a-date" },
        refusals: { "a household lead": householdRefusal, "the Board": dateRefusal, "the form's second guardian": householdRefusal, "the form's child": householdRefusal },
    },
    {
        title: "an archived household",
        archived: true,
        person: {},
        refusals: { "a household lead": archivedRefusal, "the Board": archivedRefusal, "the form's second guardian": archivedRefusal, "the form's child": archivedRefusal },
    },
];

describe.each(CASES)("adding $title", ({ treehouseHousehold, archived, person, refusals }) => {
    it.each(CALLER_NAMES)("is refused for %s, writing nothing", async (caller) => {
        if (treehouseHousehold) householdEmails = [STAFF_ADDRESS];
        if (archived) jest.mocked(lockLiveHouseholds).mockRejectedValueOnce(new ArchivedHouseholdError());

        const res = await CALLERS[caller]({ ...NEW_PERSON, ...person });

        const { error, fields } = await res.json();
        expect({ status: res.status, error, fields }).toEqual(refusals[caller]);
        expect(removeAliasesForSignInEmail).not.toHaveBeenCalled();
        expect(tx.person.create).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(reconcileAndWarn).not.toHaveBeenCalled();
    });
});

describe("the Board's own refusals", () => {
    const ownHousehold = () => jest.mocked(findSelfGrantRefusal)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ actorId: BOARD, affectedEntityId: BOARD, newData: {} });

    it.each<[string, () => unknown]>([
        ["the Board member's own", ownHousehold],
        ["without a lead", () => tx.person.count.mockResolvedValueOnce(0)],
    ])("come after the one for a Treehouse account's household, when the household is also %s", async (_which, arrange) => {
        householdEmails = [STAFF_ADDRESS];
        arrange();

        const res = await boardAdds(NEW_PERSON);

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(TREEHOUSE_HOUSEHOLD_REFUSAL);
    });

    it.each<[string, number, () => unknown]>([
        ["the Board member's own", 403, ownHousehold],
        ["without a lead", 409, () => tx.person.count.mockResolvedValueOnce(0)],
    ])("remove no alias and add nobody when the household is %s", async (_which, status, arrange) => {
        arrange();

        const res = await boardAdds({ ...NEW_PERSON, email: "new@example.com" });

        expect(res.status).toBe(status);
        expect(removeAliasesForSignInEmail).not.toHaveBeenCalled();
        expect(tx.person.create).not.toHaveBeenCalled();
    });
});

describe("adding a person", () => {
    type Added = { actorId: number; cause: string; auditRows: number; selectsColumns: boolean };
    const ADDED: Record<CallerName, Added> = {
        "a household lead": { actorId: LEAD, cause: "household_add_member", auditRows: 1, selectsColumns: true },
        "the Board": { actorId: BOARD, cause: "participant_add", auditRows: 1, selectsColumns: false },
        "the form's second guardian": { actorId: LEAD, cause: "intake_add_member", auditRows: 1, selectsColumns: false },
        "the form's child": { actorId: LEAD, cause: "intake_add_member", auditRows: 1, selectsColumns: false },
    };
    const order = (mock: unknown) => (mock as jest.Mock).mock.invocationCallOrder[0];

    it.each(CALLER_NAMES)("by %s removes aliases of the address, creates them, then rechecks the contacts", async (caller) => {
        const { actorId, cause, auditRows, selectsColumns } = ADDED[caller];

        const res = await CALLERS[caller]({ ...NEW_PERSON, email: "New@Example.com" });

        expect(res.status).toBe(200);
        expect(jest.mocked(removeAliasesForSignInEmail).mock.calls).toEqual([[tx, "New@Example.com", { actorId, actorSystem: null }, cause]]);
        expect(tx.person.create).toHaveBeenCalledTimes(1);
        const created = tx.person.create.mock.calls[0][0];
        expect(created.data).toMatchObject({ id: 500, householdId: HOUSEHOLD, name: "New Person", email: "new@example.com", dateOfBirth: null, isDeclaredAdult: true });
        expect(!!created.select).toBe(selectsColumns);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(auditRows);
        expect(jest.mocked(reconcileAndWarn).mock.calls).toEqual([[tx, HOUSEHOLD]]);
        expect(order(lockLiveHouseholds)).toBeLessThan(order(removeAliasesForSignInEmail));
        expect(order(removeAliasesForSignInEmail)).toBeLessThan(order(tx.person.create));
        expect(order(tx.person.create)).toBeLessThan(order(reconcileAndWarn));
    });

    it.each(CALLER_NAMES)("by %s with no address removes no alias and writes no address", async (caller) => {
        expect((await CALLERS[caller](NEW_PERSON)).status).toBe(200);

        expect(removeAliasesForSignInEmail).not.toHaveBeenCalled();
        expect(tx.person.create.mock.calls[0][0].data).not.toHaveProperty("email");
    });

    /** The audit row for person `id`, added by `actorId`. */
    const auditRow = (actorId: number, id: number, name: string, email: string | null) => ({
        data: expect.objectContaining({ actorId, action: "EDIT", tableName: "Person", affectedEntityId: id, newData: { householdId: HOUSEHOLD, email, name } }),
    });

    it.each(CALLER_NAMES)("by %s audits who added them, with the details stored", async (caller) => {
        expect((await CALLERS[caller]({ ...NEW_PERSON, email: "New@Example.com" })).status).toBe(200);

        expect(tx.auditLog.create.mock.calls).toEqual([[auditRow(ADDED[caller].actorId, 500, "New Person", "new@example.com")]]);
    });

    it("audits each person the form adds", async () => {
        jest.mocked(mintPersonId).mockResolvedValueOnce(501).mockResolvedValueOnce(502).mockResolvedValueOnce(503);

        const res = await saveForm({ secondaryParent: NEW_PERSON, children: [{ name: "One", dob: "2015-01-01" }, { name: "Two", dob: "2017-01-01" }] });

        expect(res.status).toBe(200);
        expect(tx.auditLog.create.mock.calls).toEqual([
            [auditRow(LEAD, 501, "New Person", null)],
            [auditRow(LEAD, 502, "One", null)],
            [auditRow(LEAD, 503, "Two", null)],
        ]);
    });

    it.each(CALLER_NAMES)("by %s stores a date of birth under 25, not declared an adult", async (caller) => {
        expect((await CALLERS[caller]({ ...NEW_PERSON, dob: "2015-01-01" })).status).toBe(200);

        expect(tx.person.create.mock.calls[0][0].data).toMatchObject({ dateOfBirth: new Date("2015-01-01T00:00:00Z"), isDeclaredAdult: false });
    });

    it("rechecks the contacts once, after everyone the form adds", async () => {
        const res = await saveForm({ secondaryParent: NEW_PERSON, children: [{ name: "One", dob: "2015-01-01" }, { name: "Two", dob: "2017-01-01" }] });

        expect(res.status).toBe(200);
        expect(tx.person.create).toHaveBeenCalledTimes(3);
        expect(reconcileAndWarn).toHaveBeenCalledTimes(1);
        expect(order(reconcileAndWarn)).toBeGreaterThan(tx.person.create.mock.invocationCallOrder[2]);
    });
});
