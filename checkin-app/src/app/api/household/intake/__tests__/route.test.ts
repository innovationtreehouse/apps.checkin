/**
 * @jest-environment node
 *
 * Program-context household intake save. It is a thin, PROCESS-FREE wrapper
 * over the membership intake service: it must save to the caller's OWN household
 * (saveIntake always takes the session user's id) and must NEVER open or advance
 * an OrgMembershipProcess (startIntake/submitIntake). The GET read is covered by
 * api/membership/__tests__/intakeStateReads.test.ts. Mocks the service + session
 * the way participantPiiMinimization.test.ts does, so it runs in the default
 * suite with no live DB.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { getKioskPublicKeys, verifyKioskSignature } from "@/lib/verify-kiosk";
import * as intake from "@/lib/membership/intake";
import { InvalidDobError } from "@/lib/person/adultDob";
import { POST } from "@/app/api/household/intake/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/verify-kiosk", () => ({
    getKioskPublicKeys: jest.fn(),
    verifyKioskSignature: jest.fn(),
}));
jest.mock("@/lib/membership/intake", () => ({
    __esModule: true,
    getIntakeState: jest.fn(),
    saveIntake: jest.fn(),
    // Present so the process-free assertions below can prove they're untouched.
    startIntake: jest.fn(),
    submitIntake: jest.fn(),
    IntakeError: class IntakeError extends Error {
        constructor(public code: string, message: string) {
            super(message);
        }
    },
}));

const mockSession = getServerSession as jest.Mock;

beforeEach(() => {
    jest.clearAllMocks();
    (getKioskPublicKeys as jest.Mock).mockReturnValue([]);
    (verifyKioskSignature as jest.Mock).mockReturnValue({ ok: false });
    mockSession.mockResolvedValue(null);
});

function jsonReq(body: unknown): NextRequest {
    return new Request("http://localhost/api/household/intake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    }) as unknown as NextRequest;
}

describe("POST /api/household/intake", () => {
    it("saves to the caller's own household and never touches a membership process", async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        (intake.saveIntake as jest.Mock).mockResolvedValue({ state: { ok: true }, rejections: [] });

        // A malicious body cannot redirect the save at another household: the
        // route passes the SESSION id, ignoring any id in the payload.
        const res = await POST(jsonReq({ primaryParent: { name: "Me" }, userId: 999 }));

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ state: { ok: true }, rejections: [] });
        expect(intake.saveIntake).toHaveBeenCalledWith(7, { primaryParent: { name: "Me" }, userId: 999 });
        expect(intake.startIntake).not.toHaveBeenCalled();
        expect(intake.submitIntake).not.toHaveBeenCalled();
    });

    it("returns the save's emergency-contact warning", async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        const warning = { code: "EMERGENCY_CONTACT_CONFLICT", householdId: 3, conflictedContactIds: [31], hasValidContact: false, message: "Please add one." };
        (intake.saveIntake as jest.Mock).mockResolvedValue({ state: { ok: true }, rejections: [], warning });

        const res = await POST(jsonReq({ children: [{ name: "Aunt May" }] }));

        expect(res.status).toBe(200);
        expect((await res.json()).warning).toEqual(warning);
    });

    it("rejects an unauthenticated caller with 401", async () => {
        mockSession.mockResolvedValue(null);
        const res = await POST(jsonReq({ primaryParent: { name: "Me" } }));
        expect(res.status).toBe(401);
        expect(intake.saveIntake).not.toHaveBeenCalled();
    });
});

describe("POST /api/household/intake — an unreadable date of birth", () => {
    it("answers 400 with the message", async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        (intake.saveIntake as jest.Mock).mockRejectedValue(new InvalidDobError());

        const res = await POST(jsonReq({ children: [{ name: "Kid", dob: "not-a-date" }] }));

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(new InvalidDobError().message);
    });
});
