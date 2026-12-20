/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";
import { notifyCoreVolunteerChange } from "@/lib/notifications";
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
jest.mock("@/lib/notifications", () => ({ notifyCoreVolunteerChange: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/auditActor", () => ({ personActor: (id: number) => ({ actorId: id }), recordAudit: jest.fn() }));
jest.mock("@/lib/membership/positionCheck", () => ({
    gatePositionCheck: jest.fn().mockResolvedValue(null),
    emailAfterAssignment: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ refuseSelfGrant: jest.fn().mockResolvedValue(false), SELF_GRANT_REFUSAL_MESSAGE: "no" }));
jest.mock("@/lib/household/archiveGuard", () => ({ lockLiveHouseholdsOf: jest.fn() }));
jest.mock("@/lib/appSettings", () => ({ orgToday: jest.fn().mockResolvedValue(new Date("2026-12-19")) }));

const program = { id: 3, name: "Robotics", leadMentorId: 99 };
const mockNotify = notifyCoreVolunteerChange as jest.Mock;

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
        expect(mockNotify).toHaveBeenCalledWith(program, 5, isCore);
    });

    it.each([true, false])("emails nobody when isCore stays %s", async (isCore) => {
        mockTx.programVolunteer.findUnique.mockResolvedValue({ isCore });
        mockTx.programVolunteer.update.mockResolvedValue({ programId: 3, personId: 5, isCore });
        const res = await call(PATCH, "PATCH", { personId: 5, isCore });
        expect(res.status).toBe(200);
        expect(mockNotify).not.toHaveBeenCalled();
    });
});

describe("DELETE /api/programs/[id]/volunteers core-volunteer emails", () => {
    it("emails a removed core volunteer that they are no longer core", async () => {
        mockTx.programVolunteer.delete.mockResolvedValue({ programId: 3, personId: 5, isCore: true });
        const res = await call(DELETE, "DELETE", { personId: 5 });
        expect(res.status).toBe(200);
        expect(mockNotify).toHaveBeenCalledWith(program, 5, false);
    });

    it("emails nobody when a plain volunteer is removed", async () => {
        mockTx.programVolunteer.delete.mockResolvedValue({ programId: 3, personId: 5, isCore: false });
        await call(DELETE, "DELETE", { personId: 5 });
        expect(mockNotify).not.toHaveBeenCalled();
    });
});
