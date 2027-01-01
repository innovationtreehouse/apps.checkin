/**
 * @jest-environment node
 *
 * A household lead and the Board each edit a person's sign-in email. Both make the same checks and
 * writes in the same order, and each keeps its own rules around them.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/household/member/route";
import { PUT } from "@/app/api/membership-ops/people/[id]/route";
import { ORG_DOMAIN } from "@/lib/config";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { HouseholdLeadEmailError, householdLeadship } from "@/lib/household/leads";
import { TREEHOUSE_SIGN_IN_REFUSAL } from "@/lib/household/treehouseAccount";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn(), logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        volunteerDesignation: { findMany: jest.fn().mockResolvedValue([]) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(),
    },
}));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ ...jest.requireActual("@/lib/membership/selfGrantGuard"), refuseSelfGrant: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/programs/leaderEligibility", () => ({ ...jest.requireActual("@/lib/programs/leaderEligibility"), leaderEmailClearRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/household/archiveGuard", () => ({ ...jest.requireActual("@/lib/household/archiveGuard"), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/household/leads", () => ({ ...jest.requireActual("@/lib/household/leads"), householdLeadship: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({
    ...jest.requireActual("@/lib/emergencyContacts/service"),
    reconcileAndWarn: jest.fn().mockResolvedValue(null),
    reconcileHouseholdConflicts: jest.fn(),
}));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));

const HOUSEHOLD = 10;
const LEAD = 1;
const TARGET = 2;
const BOARD = 3;
const STORED = "old@example.com";
const NEW = "new@example.com";
const STAFF_ADDRESS = `front-desk@${ORG_DOMAIN}`;
const STAFF_ADDRESS_TAGGED = `front-desk+desk@${ORG_DOMAIN}`;
const REASON = "Asked by phone";

/** What the transaction did, in order. */
type Step = "lock" | "lead check" | "treehouse check" | "remove aliases" | "unlink sign-ins" | "update" | "readdress mail" | "trust check";
let steps: Step[];
/** The household's leads, as the lead-with-an-email check reads them. */
let leads: { id: number; email: string | null }[];

const tx = {
    person: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), count: jest.fn(), update: jest.fn() },
    account: { deleteMany: jest.fn() },
    emailOutbox: { updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
};

const NO_GRANTS = { roles: 0, programsLed: 0, programVolunteers: 0, bgAttestationsAsSubject: 0, personBgProcesses: 0, toolStatuses: 0 };

/** The person being edited, with the columns and relations either route reads. */
function onFile(email: string | null, grants: Partial<typeof NO_GRANTS> = {}) {
    return {
        id: TARGET, householdId: HOUSEHOLD, name: "Pat", nickname: null, email, phone: null,
        dateOfBirth: null, isDeclaredAdult: true, ageToCome: null,
        lastBackgroundCheck: null, canAccessStaging: false,
        household: { orgMembership: null },
        _count: { accounts: 0, ...NO_GRANTS, ...grants },
        budgetOwnersOwned: [], budgetOwnerTreasurerships: [], instancesLed: [],
    };
}

function request(method: string, path: string, body: Record<string, unknown>) {
    return new Request(`http://localhost${path}`, { method, body: JSON.stringify(body) }) as unknown as NextRequest;
}

const signIn = (user: Record<string, unknown>) => (getServerSession as jest.Mock).mockResolvedValue({ user });

const CALLERS = {
    "a household lead": (body: Record<string, unknown>): Promise<Response> => {
        signIn({ id: LEAD, householdId: HOUSEHOLD, email: "lead@example.com" });
        return PATCH(request("PATCH", "/api/household/member", { personId: TARGET, ...body }));
    },
    "the Board": (body: Record<string, unknown>): Promise<Response> => {
        signIn({ id: BOARD, isBoardMember: true });
        return PUT(request("PUT", `/api/membership-ops/people/${TARGET}`, { ...body, emailChangeReason: REASON }), { params: Promise.resolve({ id: String(TARGET) }) });
    },
};
type CallerName = keyof typeof CALLERS;
const CALLER_NAMES = Object.keys(CALLERS) as CallerName[];

const did = (step: Step) => { steps.push(step); };

beforeEach(() => {
    jest.clearAllMocks();
    steps = [];
    leads = [{ id: LEAD, email: "lead@example.com" }];
    (prisma.$transaction as jest.Mock).mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    (prisma.person.findUnique as jest.Mock).mockResolvedValue(onFile(STORED));
    (householdLeadship as jest.Mock).mockResolvedValue({ householdId: HOUSEHOLD, isLead: true });
    (lockLiveHouseholds as jest.Mock).mockImplementation(async () => did("lock"));
    jest.mocked(removeAliasesForSignInEmail).mockImplementation(async () => did("remove aliases"));
    tx.person.findFirst.mockResolvedValue({ id: TARGET, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
    tx.person.findMany.mockImplementation(async () => { did("lead check"); return leads; });
    tx.person.count.mockImplementation(async () => { did("treehouse check"); return 1; });
    tx.person.findUnique.mockImplementation(async () => { did("trust check"); return null; });
    tx.person.update.mockImplementation(async ({ data }: { data: { email?: string | null } }) => {
        did("update");
        return { id: TARGET, householdId: HOUSEHOLD, name: "Pat", email: data.email === undefined ? STORED : data.email };
    });
    tx.account.deleteMany.mockImplementation(async () => { did("unlink sign-ins"); return { count: 1 }; });
    tx.emailOutbox.updateMany.mockImplementation(async () => did("readdress mail"));
});

/** The email columns of the one person update, or null when nothing was written. */
function emailColumnsWritten() {
    if (tx.person.update.mock.calls.length === 0) return null;
    expect(tx.person.update).toHaveBeenCalledTimes(1);
    const { email, emailUndeliverableAt } = tx.person.update.mock.calls[0][0].data;
    return { email, emailUndeliverableAt };
}

type Outcome = { status: number; error?: string; steps: Step[]; columns: { email?: string | null; emailUndeliverableAt?: null } | null };
const ONLY_LEAD_REFUSED: Outcome = { status: 409, error: new HouseholdLeadEmailError().message, steps: ["lock", "lead check"], columns: null };
const TREEHOUSE_REFUSED: Outcome = { status: 409, error: TREEHOUSE_SIGN_IN_REFUSAL, steps: ["lock", "lead check", "treehouse check"], columns: null };
const NO_EMAIL_WRITTEN: Outcome = { status: 200, steps: ["lock", "update"], columns: {} };
const CLEARED = { email: null, emailUndeliverableAt: null };

type Case = { title: string; stored?: string | null; onlyLead?: boolean; body: Record<string, unknown>; outcomes: Record<CallerName, Outcome> };
const CASES: Case[] = [
    {
        title: "a changed address",
        body: { email: NEW },
        outcomes: {
            "a household lead": { status: 200, steps: ["lock", "lead check", "remove aliases", "update", "readdress mail", "trust check"], columns: { email: NEW, emailUndeliverableAt: null } },
            "the Board": { status: 200, steps: ["lock", "lead check", "remove aliases", "unlink sign-ins", "update", "readdress mail"], columns: { email: NEW, emailUndeliverableAt: null } },
        },
    },
    {
        title: "a first address",
        stored: null,
        body: { email: NEW },
        outcomes: {
            "a household lead": { status: 200, steps: ["lock", "lead check", "remove aliases", "update", "trust check"], columns: { email: NEW, emailUndeliverableAt: null } },
            "the Board": { status: 200, steps: ["lock", "lead check", "remove aliases", "unlink sign-ins", "update"], columns: { email: NEW, emailUndeliverableAt: null } },
        },
    },
    {
        title: "the stored address in another case, with spaces",
        body: { email: " Old@Example.com " },
        outcomes: {
            "a household lead": { status: 200, steps: ["lock", "lead check", "update", "trust check"], columns: { email: STORED } },
            "the Board": { status: 200, steps: ["lock", "update"], columns: { email: STORED } },
        },
    },
    // Readdressing mail to no address takes two writes.
    ...["", null].map((email): Case => ({
        title: `a cleared address (${JSON.stringify(email)})`,
        body: { email },
        outcomes: {
            "a household lead": { status: 200, steps: ["lock", "lead check", "update", "readdress mail", "readdress mail", "trust check"], columns: CLEARED },
            "the Board": { status: 200, steps: ["lock", "lead check", "unlink sign-ins", "update", "readdress mail", "readdress mail"], columns: CLEARED },
        },
    })),
    {
        title: "no address sent",
        body: { name: "Pat B" },
        outcomes: { "a household lead": NO_EMAIL_WRITTEN, "the Board": NO_EMAIL_WRITTEN },
    },
    {
        title: "a cleared address of the only lead with one",
        onlyLead: true,
        body: { email: "" },
        outcomes: { "a household lead": ONLY_LEAD_REFUSED, "the Board": ONLY_LEAD_REFUSED },
    },
    {
        title: "a Treehouse address",
        body: { email: STAFF_ADDRESS },
        outcomes: { "a household lead": TREEHOUSE_REFUSED, "the Board": TREEHOUSE_REFUSED },
    },
    {
        title: "a stored Treehouse address with a plus tag added",
        stored: STAFF_ADDRESS,
        body: { email: STAFF_ADDRESS_TAGGED },
        outcomes: {
            "a household lead": { status: 200, steps: ["lock", "lead check", "remove aliases", "update", "readdress mail", "trust check"], columns: { email: STAFF_ADDRESS_TAGGED, emailUndeliverableAt: null } },
            "the Board": TREEHOUSE_REFUSED,
        },
    },
];

describe.each(CASES)("an edit with $title", ({ stored = STORED, onlyLead, body, outcomes }) => {
    it.each(CALLER_NAMES)("by %s", async (caller) => {
        (prisma.person.findUnique as jest.Mock).mockResolvedValue(onFile(stored));
        if (onlyLead) leads = [{ id: TARGET, email: stored }, { id: LEAD, email: null }];

        const res = await CALLERS[caller](body);

        const { error } = await res.json();
        expect({ status: res.status, error, steps, columns: emailColumnsWritten() }).toEqual(outcomes[caller]);
        if (res.status !== 200) expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
});

it.each<[CallerName, number, string]>([
    ["a household lead", LEAD, "household_card_edit"],
    ["the Board", BOARD, "board_email_change"],
])("the alias removal by %s is audited to them, with its cause", async (caller, actorId, cause) => {
    await CALLERS[caller]({ email: NEW });

    expect(jest.mocked(removeAliasesForSignInEmail).mock.calls).toEqual([[tx, NEW, { actorId, actorSystem: null }, cause]]);
});

it("a lead resending a grant holder's address, with a plus tag, writes no address and checks nothing", async () => {
    (prisma.person.findUnique as jest.Mock).mockResolvedValue(onFile(STORED, { roles: 1 }));

    const res = await CALLERS["a household lead"]({ email: "old+tag@example.com" });

    expect(res.status).toBe(200);
    expect(steps).toEqual(["lock", "update"]);
    expect(emailColumnsWritten()).toEqual({});
});

describe("audit rows", () => {
    const rows = () => tx.auditLog.create.mock.calls.map(([{ data }]) => data);

    it("a lead's edit records the person as saved", async () => {
        await CALLERS["a household lead"]({ email: NEW });

        expect(rows()).toEqual([
            { actorId: LEAD, action: "EDIT", tableName: "Person", affectedEntityId: TARGET, newData: { id: TARGET, householdId: HOUSEHOLD, name: "Pat", email: NEW } },
        ]);
    });

    it.each([["changed", NEW], ["cleared", ""]])("a Board edit with a %s address records it, the reason and the unlinked sign-ins", async (_which, email) => {
        await CALLERS["the Board"]({ email });

        expect(rows()).toEqual([
            {
                actorId: BOARD, action: "EDIT", tableName: "Person", affectedEntityId: TARGET,
                oldData: expect.objectContaining({ email: STORED }),
                newData: { email, emailVerified: null, googleId: null, emailUndeliverableAt: null, householdJoinPending: false, emailChangeReason: REASON },
            },
            { actorId: BOARD, action: "DELETE", tableName: "Account", affectedEntityId: TARGET, oldData: { linkedAccounts: 1 }, newData: { reason: "email changed" } },
        ]);
    });

    it("a Board edit that resends the stored address records only the address", async () => {
        await CALLERS["the Board"]({ email: STORED });

        expect(rows()).toHaveLength(1);
        expect(rows()[0].newData).toEqual({ email: STORED });
    });
});
