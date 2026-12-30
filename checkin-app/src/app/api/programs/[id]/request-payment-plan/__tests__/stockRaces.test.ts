/**
 * @jest-environment node
 *
 * Races from the programs TLA+ model (spec/ProgImpl_v2.tla), replayed on an
 * in-memory database that keeps a transaction's writes private until it
 * commits, as Postgres does under Read Committed. A hook runs after every
 * commit, standing in for a concurrent actor that sees only committed rows.
 *   F3: a Board approval between the request flag and the hold stamp.
 *   F6: a committed seat change whose stock delta is not yet owed, which the
 *       re-arm recount would count and then see added again.
 */
import { POST as RequestPost } from "@/app/api/programs/[id]/request-payment-plan/route";
import { POST as ApprovePost } from "@/app/api/finance-ops/payment-plans/route";
import prisma from "@/lib/prisma";
import { enqueueReviewTeam, enqueueScholarshipAck } from "@/lib/scholarshipEmails";
import { deliverOutbox } from "@/lib/emailOutbox";

type Rec = Record<string, unknown>;
const mockDb: {
    pp: Rec; program: Rec; failCarry: boolean;
    onCommit: (db: { pp: Rec; program: Rec }) => Promise<void>;
    onRollback: (db: { pp: Rec; program: Rec }) => Promise<void>;
} = {
    pp: {},
    program: {},
    failCarry: false,
    onCommit: async () => {},
    onRollback: async () => {},
};

jest.mock("@/lib/prisma", () => {
    const matches = (row: Rec, where: Rec): boolean => Object.entries(where).every(([k, cond]) => {
        if (k === "AND") return Array.isArray(cond) && cond.every((clause: Rec) => matches(row, clause));
        if (k === "OR" || k === "person" || k === "programId_personId") return true;
        const v = row[k];
        if (cond === null) return v === null;
        if (cond !== null && typeof cond === "object") {
            const c = cond as Rec;
            if ("not" in c) return v !== null;
            if ("in" in c) return (c.in as unknown[]).includes(v);
            return true;
        }
        return v === cond;
    });
    const apply = (row: Rec, data: Rec) => {
        for (const [k, v] of Object.entries(data)) {
            row[k] = v !== null && typeof v === "object" && !(v instanceof Date) && "increment" in (v as Rec)
                ? (row[k] as number) + ((v as { increment: number }).increment)
                : v;
        }
    };
    // `state` is the committed db, or a transaction's private copy; `commit` runs after an autocommit write.
    const client = (state: { pp: Rec; program: Rec }, commit: () => Promise<void>): Rec => ({
        programParticipant: {
            findFirst: async () => ({ ...state.pp }),
            findUnique: async () => ({ ...state.pp, person: { id: state.pp.personId, householdId: null, name: "Kid", dateOfBirth: null, isDeclaredAdult: false }, program: { ...state.program } }),
            updateMany: async ({ where, data }: { where: Rec; data: Rec }) => {
                if (!matches(state.pp, where)) return { count: 0 };
                apply(state.pp, data);
                await commit();
                return { count: 1 };
            },
        },
        program: {
            findUnique: async () => ({ ...state.program }),
            update: async ({ data }: { data: Rec }) => {
                if (mockDb.failCarry && "shopifyStockCarry" in data) throw new Error("carry write failed");
                apply(state.program, data); await commit(); return { ...state.program }; },
            updateMany: async ({ where, data }: { where: Rec; data: Rec }) => {
                if (!matches(state.program, where)) return { count: 0 };
                apply(state.program, data);
                await commit();
                return { count: 1 };
            },
        },
        person: { findUnique: async () => ({ householdId: null }), findFirst: async () => null, findMany: async () => [] },
        auditLog: { create: async () => ({}) },
        boardSettings: { findUnique: async () => null },
        $queryRaw: async () => [],
        $queryRawUnsafe: async () => [],
    });
    const committed = () => mockDb;
    const root = client(new Proxy({} as { pp: Rec; program: Rec }, { get: (_t, k: "pp" | "program") => committed()[k] }), () => mockDb.onCommit(mockDb));
    root.$transaction = async (fn: (tx: Rec) => Promise<unknown>) => {
        const staged = { pp: { ...mockDb.pp }, program: { ...mockDb.program } };
        let result: unknown;
        try {
            result = await fn(client(staged, async () => {}));
        } catch (error) {
            await mockDb.onRollback(mockDb);
            throw error;
        }
        mockDb.pp = staged.pp;
        mockDb.program = staged.program;
        await mockDb.onCommit(mockDb);
        return result;
    };
    return { __esModule: true, default: root };
});

const mockUser = { id: 99, isBoardMember: true, isFinance: true, isSysadmin: false };
jest.mock("@/lib/auth", () => ({
    withAuth: (_o: unknown, h: (req: unknown, auth: unknown, ctx: unknown) => unknown) =>
        (req: unknown, ctx: unknown) => h(req, { type: "session", user: mockUser }, ctx),
}));
jest.mock("@/security/handler", () => ({ handler: jest.fn() }));
jest.mock("@/lib/orgMembership", () => ({ isActiveOrgMember: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/conflictOfInterest", () => ({ hasHouseholdConflict: jest.fn().mockResolvedValue(false) }));
jest.mock("@/lib/scholarshipEmails", () => ({
    resolveScholarshipRecipients: jest.fn().mockResolvedValue([]),
    enqueueReviewTeam: jest.fn().mockResolvedValue([]),
    enqueueScholarshipAck: jest.fn().mockResolvedValue([]),
}));
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn() }));
jest.mock("@/lib/emailOutbox", () => ({ ...jest.requireActual("@/lib/emailOutbox"), deliverOutbox: jest.fn() }));
jest.mock("@/lib/logger", () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logBackendError: jest.fn(),
    logIntegrationError: jest.fn(),
}));
// No store credentials: the push records what it owes and stops, so the carry stays inspectable.
jest.mock("@/lib/config", () => {
    const actual = jest.requireActual("@/lib/config");
    return { config: { ...actual.config, shopifyMockActive: () => false, shopifyStoreDomain: () => null } };
});

const PROGRAM = 1;
const KID = 5;

function seed() {
    mockDb.failCarry = false;
    mockDb.onCommit = async () => {};
    mockDb.onRollback = async () => {};
    mockDb.program = { id: PROGRAM, name: "Robotics", shopifyVariantId: "pub", maxParticipants: 2, shopifyStockCarry: 0, shopifyStockPushNeededAt: null };
    mockDb.pp = { programId: PROGRAM, personId: KID, status: "PENDING", isPaymentPlanRequested: false, feeHelpRequest: "NONE", inventoryHeldAt: null, paymentPlanDeniedAt: null, seatTakenWithoutSaleAt: null, pendingSince: new Date() };
}

const requestHold = () => RequestPost(
    new Request("http://x/api/programs/1/request-payment-plan", { method: "POST", body: JSON.stringify({ personId: KID, kind: "SCHOLARSHIP" }) }),
    { params: Promise.resolve({ id: String(PROGRAM) }) },
);
const approve = () => ApprovePost(
    new Request("http://x/api/finance-ops/payment-plans", { method: "POST", body: JSON.stringify({ programId: PROGRAM, personId: KID }) }),
);

/** Seats the store must not sell: ACTIVE, or PENDING with a hold. */
const taken = (pp: Rec) => (pp.status === "ACTIVE" || pp.inventoryHeldAt !== null ? 1 : 0);

describe("scholarship hold vs concurrent readers (programs TLA+ model)", () => {
    beforeEach(seed);

    it("a Board approval right after the request flag still finds the hold, so the place keeps its store unit", async () => {
        let approved = false;
        mockDb.onCommit = async (db) => {
            if (approved || db.pp.feeHelpRequest !== "OPEN") return;
            approved = true;
            await approve();
        };
        expect((await requestHold()).status).toBe(200);
        expect(approved).toBe(true);
        expect(mockDb.pp.status).toBe("ACTIVE");
        // The approved place records the -1 the hold took, so a withdrawal returns it.
        expect(mockDb.pp.seatTakenWithoutSaleAt).not.toBeNull();
        expect(mockDb.program.shopifyStockCarry).toBe(-1);
    });

    it("no committed state shows a held seat whose -1 is not yet owed", async () => {
        const seen: { taken: number; carry: number }[] = [];
        mockDb.onCommit = async (db) => { seen.push({ taken: taken(db.pp), carry: db.program.shopifyStockCarry as number }); };
        expect((await requestHold()).status).toBe(200);
        expect(seen.length).toBeGreaterThan(0);
        for (const s of seen) expect(s.carry).toBe(-s.taken);
        expect(mockDb.pp.inventoryHeldAt).not.toBeNull();
    });
});

describe("a request whose -1 failed while a concurrent request placed the hold", () => {
    beforeEach(seed);

    it("succeeds: the concurrent request recorded it", async () => {
        mockDb.failCarry = true;
        mockDb.onRollback = async (db) => {
            Object.assign(db.pp, { isPaymentPlanRequested: true, feeHelpRequest: "OPEN", inventoryHeldAt: new Date() });
        };
        const res = await requestHold();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true });
    });

    it("is a 500 when nothing recorded the request", async () => {
        mockDb.failCarry = true;
        mockDb.onRollback = async (db) => { db.pp.status = "ACTIVE"; };
        expect((await requestHold()).status).toBe(500);
    });
});

describe("the request's emails", () => {
    beforeEach(() => {
        seed();
        jest.clearAllMocks();
    });

    it("a fresh hold writes the review-team email and the acknowledgement in the hold's transaction, and sends them after it commits", async () => {
        jest.mocked(enqueueReviewTeam).mockResolvedValueOnce([1]);
        jest.mocked(enqueueScholarshipAck).mockResolvedValueOnce([2]);

        expect((await requestHold()).status).toBe(200);

        expect(jest.mocked(enqueueReviewTeam).mock.calls[0][0]).not.toBe(prisma);
        expect(jest.mocked(enqueueScholarshipAck).mock.calls[0][2]).toBe("scholarship.ackProgram");
        expect(deliverOutbox).toHaveBeenCalledWith([1, 2]);
    });

    it("a failed -1 drops the hold's emails and writes the hold-failed acknowledgement with the request", async () => {
        mockDb.failCarry = true;
        jest.mocked(enqueueReviewTeam).mockResolvedValueOnce([1]).mockResolvedValueOnce([3]);
        jest.mocked(enqueueScholarshipAck).mockResolvedValueOnce([2]).mockResolvedValueOnce([4]);

        expect((await requestHold()).status).toBe(200);

        expect(jest.mocked(enqueueScholarshipAck).mock.calls[1][2]).toBe("scholarship.ackProgramHoldFailed");
        expect(deliverOutbox).toHaveBeenCalledTimes(1);
        expect(deliverOutbox).toHaveBeenCalledWith([3, 4]);
    });

    it("the request a concurrent one already recorded sends nothing", async () => {
        mockDb.failCarry = true;
        mockDb.onRollback = async (db) => {
            Object.assign(db.pp, { isPaymentPlanRequested: true, feeHelpRequest: "OPEN", inventoryHeldAt: new Date() });
        };

        expect((await requestHold()).status).toBe(200);

        expect(deliverOutbox).toHaveBeenCalledWith([]);
    });
});
