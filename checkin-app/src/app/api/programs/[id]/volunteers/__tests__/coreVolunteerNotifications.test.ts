/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";
import { enqueueCoreVolunteerChange } from "@/lib/changeNotices";
import { deliverOutbox } from "@/lib/emailOutbox";
import { DELETE, PATCH } from "@/app/api/programs/[id]/volunteers/route";

const mockTx = {
    programVolunteer: { findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        program: { findUnique: jest.fn() },
        person: { findUnique: jest.fn(), findFirst: jest.fn() },
        $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(mockTx)),
    },
}));
jest.mock("@/lib/auth", () => ({
    withAuth: (_o: unknown, h: (req: unknown, auth: unknown, ctx: unknown) => unknown) =>
        (req: unknown, ctx: unknown) => h(req, { type: "session", user: { id: 1, isBoardMember: true, isSysadmin: false } }, ctx),
}));
jest.mock("@/lib/changeNotices", () => ({ enqueueCoreVolunteerChange: jest.fn().mockResolvedValue(100) }));
jest.mock("@/lib/emailOutbox", () => ({ deliverOutbox: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/auditActor", () => ({ personActor: (id: number) => ({ actorId: id }), recordAudit: jest.fn().mockResolvedValue({ id: 55 }) }));
jest.mock("@/lib/membership/positionCheck", () => ({
    gatePositionCheck: jest.fn().mockResolvedValue(null),
    emailAfterAssignment: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ refuseSelfGrant: jest.fn().mockResolvedValue(false), SELF_GRANT_REFUSAL_MESSAGE: "no" }));
jest.mock("@/lib/household/archiveGuard", () => ({ lockLiveHouseholdsOf: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({ orgToday: jest.fn().mockResolvedValue(new Date("2026-12-19")) }));

const program = { id: 3, name: "Robotics", leadMentorId: 99 };
const mockEnqueue = enqueueCoreVolunteerChange as jest.Mock;
const mockDeliver = deliverOutbox as jest.Mock;

const call = (handler: typeof PATCH, method: string, body: Record<string, unknown>) => handler(
    new Request("http://x/api/programs/3/volunteers", { method, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: "3" }) },
);

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.program.findUnique as jest.Mock).mockResolvedValue(program);
    (prisma.person.findFirst as jest.Mock).mockResolvedValue({ householdId: 8 });
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: true });
});

describe("PATCH /api/programs/[id]/volunteers core-volunteer emails", () => {
    it.each([
        [true, false],
        [false, true],
    ])("emails the volunteer when isCore goes to %s", async (isCore, wasCore) => {
        mockTx.programVolunteer.findUnique.mockResolvedValue({ isCore: wasCore });
        mockTx.programVolunteer.update.mockResolvedValue({ programId: 3, personId: 5, isCore });
        const res = await call(PATCH, "PATCH", { personId: 5, isCore });
        expect(res.status).toBe(200);
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, program, 5, isCore, 55);
        expect(mockDeliver).toHaveBeenCalledWith([100]);
    });

    it.each([true, false])("emails nobody when isCore stays %s", async (isCore) => {
        mockTx.programVolunteer.findUnique.mockResolvedValue({ isCore });
        mockTx.programVolunteer.update.mockResolvedValue({ programId: 3, personId: 5, isCore });
        const res = await call(PATCH, "PATCH", { personId: 5, isCore });
        expect(res.status).toBe(200);
        expect(mockEnqueue).not.toHaveBeenCalled();
        expect(mockDeliver).toHaveBeenCalledWith([]);
    });
});

describe("DELETE /api/programs/[id]/volunteers core-volunteer emails", () => {
    it("emails a removed core volunteer that they are no longer core", async () => {
        mockTx.programVolunteer.delete.mockResolvedValue({ programId: 3, personId: 5, isCore: true });
        const res = await call(DELETE, "DELETE", { personId: 5 });
        expect(res.status).toBe(200);
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, program, 5, false, 55);
        expect(mockDeliver).toHaveBeenCalledWith([100]);
    });

    it("emails nobody when a plain volunteer is removed", async () => {
        mockTx.programVolunteer.delete.mockResolvedValue({ programId: 3, personId: 5, isCore: false });
        await call(DELETE, "DELETE", { personId: 5 });
        expect(mockEnqueue).not.toHaveBeenCalled();
        expect(mockDeliver).toHaveBeenCalledWith([]);
    });
});

describe("a core-volunteer change that rolls back", () => {
    it("sends nothing when the change fails to commit after the email is written", async () => {
        jest.spyOn(console, "error").mockImplementation(() => {});
        mockTx.programVolunteer.findUnique.mockResolvedValue({ isCore: false });
        mockTx.programVolunteer.update.mockResolvedValue({ programId: 3, personId: 5, isCore: true });
        (prisma.$transaction as jest.Mock).mockImplementationOnce(async (fn: (tx: unknown) => unknown) => {
            await fn(mockTx);
            throw new Error("commit failed");
        });
        const res = await call(PATCH, "PATCH", { personId: 5, isCore: true });
        expect(res.status).toBe(500);
        expect(mockEnqueue).toHaveBeenCalledWith(mockTx, program, 5, true, 55);
        expect(mockDeliver).not.toHaveBeenCalled();
    });
});
