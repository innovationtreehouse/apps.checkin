/**
 * @jest-environment node
 *
 * Deny, restore and revoke each need a reason, and the reason given is the one
 * the household's status change records.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST } from "@/app/api/membership-ops/households/route";
import { HOUSEHOLD } from "@/lib/membership/householdStatus";
import { apply } from "@/lib/lifecycle/machine";
import { notifyBoardOfDenial } from "@/lib/membership/denial";
import { deliverOutbox } from "@/lib/emailOutbox";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/conflictOfInterest", () => ({
    ...jest.requireActual("@/lib/conflictOfInterest"),
    hasHouseholdConflict: jest.fn().mockResolvedValue(false),
}));
jest.mock("@/lib/roles", () => ({ ...jest.requireActual("@/lib/roles"), lockBoardRoles: jest.fn() }));
jest.mock("@/lib/membership/householdStatus", () => ({
    ...jest.requireActual("@/lib/membership/householdStatus"),
    ensureHouseholdMembership: jest.fn().mockResolvedValue({ id: 7 }),
}));
jest.mock("@/lib/lifecycle/machine", () => ({
    ...jest.requireActual("@/lib/lifecycle/machine"),
    apply: jest.fn(),
}));
jest.mock("@/lib/membership/archive", () => ({
    ...jest.requireActual("@/lib/membership/archive"),
    lockOpenApplications: jest.fn().mockResolvedValue([]),
    closeHouseholdApplications: jest.fn(),
}));
jest.mock("@/lib/membership/denial", () => ({ notifyBoardOfDenial: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/emailOutbox", () => ({ deliverOutbox: jest.fn() }));
jest.mock("@/lib/prisma", () => {
    const orgMembership = { findUnique: jest.fn(), findUniqueOrThrow: jest.fn() };
    const tx = { orgMembership, person: { findFirst: jest.fn().mockResolvedValue(null) } };
    return {
        __esModule: true,
        default: { orgMembership, $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)) },
    };
});

const db = prisma as unknown as { orgMembership: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock } };
const statusChange = jest.mocked(apply);

const post = (body: Record<string, unknown>) =>
    POST(new Request("http://localhost/api/membership-ops/households", {
        method: "POST",
        headers: { cookie: "x=1" },
        body: JSON.stringify({ householdId: 10, ...body }),
    }) as unknown as NextRequest);

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 99, isBoardMember: true } });
    db.orgMembership.findUnique.mockResolvedValue({ id: 7 });
    db.orgMembership.findUniqueOrThrow.mockResolvedValue({ id: 7, status: "DENIED" });
    statusChange.mockResolvedValue({ applied: true, moved: true, from: "NONE", to: "DENIED" });
});

const ACTIONS = [
    { action: "deny", body: { deny: true }, message: "A reason is required to deny a household's membership." },
    { action: "restore", body: { deny: false }, message: "A reason is required to restore a denied household." },
    { action: "revoke", body: { active: false }, message: "A reason is required to revoke a household's membership." },
];

describe.each(ACTIONS)("POST $action", ({ action, body, message }) => {
    it.each([undefined, "", "   "])("refuses reason %p with a 400 and changes nothing", async (reason) => {
        const res = await post({ ...body, reason });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(message);
        expect(statusChange).not.toHaveBeenCalled();
    });

    it("records the trimmed reason on the status change", async () => {
        const res = await post({ ...body, reason: "  payment lapsed  " });
        expect(res.status).toBe(200);
        expect(statusChange).toHaveBeenCalledWith(expect.anything(), HOUSEHOLD, { id: 7 }, action, expect.objectContaining({ reason: "payment lapsed" }));
    });
});

describe("the deny's Board email", () => {
    const tx = () => (prisma.$transaction as jest.Mock);

    it("is written in the deny's transaction and sent after it commits", async () => {
        jest.mocked(notifyBoardOfDenial).mockResolvedValueOnce([55]);
        const res = await post({ deny: true, reason: "denied" });
        expect(res.status).toBe(200);
        // Only the transaction client carries `person`; the root client here does not.
        expect(notifyBoardOfDenial).toHaveBeenCalledWith(expect.objectContaining({ person: expect.anything() }), 10);
        expect(deliverOutbox).toHaveBeenCalledWith([55]);
    });

    it("is never sent when the deny rolls back", async () => {
        jest.mocked(notifyBoardOfDenial).mockResolvedValueOnce([56]);
        tx().mockImplementationOnce(async (fn: (t: unknown) => unknown) => {
            await fn({ orgMembership: db.orgMembership, person: { findFirst: jest.fn().mockResolvedValue(null) } });
            throw new Error("commit failed");
        });
        const res = await post({ deny: true, reason: "denied" });
        expect(res.status).toBe(500);
        expect(notifyBoardOfDenial).toHaveBeenCalled();
        expect(deliverOutbox).not.toHaveBeenCalled();
    });
});
