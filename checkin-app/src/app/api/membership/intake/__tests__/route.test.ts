/**
 * @jest-environment node
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { getKioskPublicKeys, verifyKioskSignature } from "@/lib/verify-kiosk";
import * as intake from "@/lib/membership/intake";
import { PATCH } from "@/app/api/membership/intake/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/verify-kiosk", () => ({
    getKioskPublicKeys: jest.fn(),
    verifyKioskSignature: jest.fn(),
}));
jest.mock("@/lib/membership/intake", () => ({
    __esModule: true,
    saveIntake: jest.fn(),
    IntakeError: class IntakeError extends Error {},
}));

const mockSession = getServerSession as jest.Mock;

beforeEach(() => {
    jest.clearAllMocks();
    (getKioskPublicKeys as jest.Mock).mockReturnValue([]);
    (verifyKioskSignature as jest.Mock).mockReturnValue({ ok: false });
});

function jsonReq(body: unknown): NextRequest {
    return new Request("http://localhost/api/membership/intake", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    }) as unknown as NextRequest;
}

describe("PATCH /api/membership/intake", () => {
    it("returns the save's emergency-contact warning beside its state and rejections", async () => {
        mockSession.mockResolvedValue({ user: { id: 7 } });
        const warning = { code: "EMERGENCY_CONTACT_CONFLICT", householdId: 3, conflictedContactIds: [31], hasValidContact: false, message: "Please add one." };
        (intake.saveIntake as jest.Mock).mockResolvedValue({ state: { ok: true }, rejections: [], warning });

        const res = await PATCH(jsonReq({ children: [{ name: "Aunt May" }] }));

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ state: { ok: true }, rejections: [], warning });
        expect(intake.saveIntake).toHaveBeenCalledWith(7, { children: [{ name: "Aunt May" }] });
    });
});
