/**
 * @jest-environment node
 */
/**
 * GET /api/membership and GET /api/household/intake serve getIntakeState through
 * handler(). The service is stubbed with a lead's full state, and the session and
 * the caller's household leadership decide what the boundary lets through.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { householdLeadship } from "@/lib/household/leads";
import { getIntakeState, IntakeError, startIntake } from "@/lib/membership/intake";
import { GET as membershipGET } from "@/app/api/membership/route";
import { GET as householdIntakeGET } from "@/app/api/household/intake/route";

jest.mock("@/lib/household/leads", () => ({ householdLeadship: jest.fn() }));
jest.mock("@/lib/membership/intake", () => {
    class MockIntakeError extends Error {
        constructor(public code: string, message: string, public fields?: string[]) {
            super(message);
        }
    }
    return { __esModule: true, getIntakeState: jest.fn(), saveIntake: jest.fn(), startIntake: jest.fn(), IntakeError: MockIntakeError };
});

const mockSession = getServerSession as jest.Mock;
const mockState = getIntakeState as jest.Mock;
const mockLeadship = householdLeadship as jest.Mock;

const SELF = 5;
const HH = 7;
const member = (id: number, name: string) => ({ id, name, email: `${name}@x.test`, dob: "1985-04-02", over25: false, allergies: "Peanuts" });

const leadState = {
    personId: SELF,
    hasHousehold: true,
    isLead: true,
    hasAdultLead: true,
    membershipStatus: "ACTIVE",
    membershipLapsed: true,
    mayOpenRenewal: false,
    renewalNotOpenNotice: null,
    hasEmergencyContact: true,
    process: { householdId: HH, id: 40, kind: "RENEWAL", status: "PENDING_EXTERNAL_ACTION", isPaymentPlanRequested: true },
    external: {
        householdId: HH,
        contractSigned: false,
        contractStarted: true,
        checkStarted: false,
        bgCleared: false,
        deepLinkUrl: "https://consent.example/start",
        signerName: "Lee",
        contractSignedAt: null,
    },
    personAgreement: null,
    householdResign: { householdId: HH, id: 42, started: false },
    ownBackgroundCheck: { personId: SELF, checkStarted: false, deepLinkUrl: "https://consent.example/start" },
    household: {
        id: HH,
        name: "Rivera",
        line1: "1 Elm St",
        line2: null,
        city: "Springfield",
        state: "OR",
        postalCode: "97477",
        emergencyContactName: "Ana",
        emergencyContactPhone: "555-0101",
        emergencyContactEmail: "ana@x.test",
    },
    primaryParent: member(SELF, "Lee"),
    secondaryParent: member(6, "Sam"),
    children: [member(9, "Kit")],
};

function signIn(claims: { householdLead: boolean; isSysadmin?: boolean }) {
    mockSession.mockResolvedValue({
        user: {
            id: SELF,
            householdId: HH,
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            isFinance: false,
            ...claims,
        },
        expires: "2099-01-01",
    });
    mockLeadship.mockResolvedValue({ householdId: HH, isLead: claims.householdLead, canManage: claims.householdLead || !!claims.isSysadmin });
}

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.person as unknown as { findMany: jest.Mock }).findMany = jest.fn().mockResolvedValue([{ id: SELF }, { id: 6 }, { id: 9 }]);
    mockState.mockResolvedValue(leadState);
});

const ROUTES = [
    ["GET /api/membership", membershipGET, "http://localhost/api/membership"],
    ["GET /api/household/intake", householdIntakeGET, "http://localhost/api/household/intake"],
] as const;

describe.each(ROUTES)("%s", (_endpoint, GET, url) => {
    const call = async () => {
        const res = await GET(new Request(url) as unknown as NextRequest);
        return { status: res.status, body: await res.json() };
    };

    it("gives a household lead the whole state, the payment-plan flag included", async () => {
        signIn({ householdLead: true });
        const { status, body } = await call();
        expect(status).toBe(200);
        expect(body).toEqual(leadState);
        expect(mockState).toHaveBeenCalledWith(SELF);
        expect(startIntake).not.toHaveBeenCalled();
    });

    it("gives a non-lead member no lead-only field, leaving the public ones", async () => {
        signIn({ householdLead: false });
        const { status, body } = await call();
        expect(status).toBe(200);
        expect(body.process).not.toHaveProperty("isPaymentPlanRequested");
        expect(body.household).not.toHaveProperty("emergencyContactName");
        expect(body.children).toEqual([{ id: 9, name: "Kit" }]);
        expect(body.membershipLapsed).toBe(true);
        expect(body.external.deepLinkUrl).toBe("https://consent.example/start");
        expect(body.hasAdultLead).toBe(true);
        expect(body.householdResign).toEqual({ householdId: HH, id: 42, started: false });
    });

    it("gives a sysadmin who is not a lead of their household no lead view", async () => {
        signIn({ householdLead: false, isSysadmin: true });
        const { body } = await call();
        expect(body.process).not.toHaveProperty("isPaymentPlanRequested");
        expect(body.primaryParent).toEqual({ id: SELF, name: "Lee" });
        expect(body.household).not.toHaveProperty("emergencyContactPhone");
    });

    it("answers an intake error with its status and code", async () => {
        signIn({ householdLead: true });
        mockState.mockRejectedValue(new IntakeError("no_household", "User not found."));
        const res = await GET(new Request(url) as unknown as NextRequest);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "User not found.", code: "no_household" });
    });

    it("refuses an unauthenticated caller with 401", async () => {
        mockSession.mockResolvedValue(null);
        const res = await GET(new Request(url) as unknown as NextRequest);
        expect(res.status).toBe(401);
        expect(mockState).not.toHaveBeenCalled();
    });
});
