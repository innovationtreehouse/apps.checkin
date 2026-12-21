/**
 * @jest-environment node
 *
 * The profile PATCH stores notification settings only when every key is an
 * email kind the Communication page lists, set to a boolean.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/profile/route";
import { NOTIFICATION_SETTINGS_REFUSAL } from "@/lib/person/notificationSettings";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() } }));
jest.mock("@/lib/getFullAttendance", () => ({ invalidateAttendanceCache: jest.fn() }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileHouseholdConflicts: jest.fn() }));
const tx = {
    $queryRaw: jest.fn(),
    person: { update: jest.fn() },
    auditLog: { create: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)),
    },
}));

const mockSession = getServerSession as jest.Mock;
const findMe = prisma.person.findUnique as jest.Mock;
const update = tx.person.update;

function patch(body: Record<string, unknown>) {
    return PATCH(new Request("http://localhost/api/profile", { method: "PATCH", body: JSON.stringify(body) }) as unknown as NextRequest);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.mockResolvedValue({ user: { id: 3 } });
    findMe.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: true, householdId: null });
    update.mockResolvedValue({});
});

describe("PATCH /api/profile — notification settings", () => {
    it("stores the listed email kinds the page sends", async () => {
        const settings = {
            emailCheckinReceipts: true,
            emailDependentCheckins: false,
            notifyNewPrograms: false,
            emailPurchaseOutcomes: true,
            emailHandEnrollments: false,
        };
        const res = await patch({ notificationSettings: settings });
        expect(res.status).toBe(200);
        expect(update.mock.calls[0][0].data.notificationSettings).toEqual(settings);
    });

    it.each([
        ["an all-email switch", { email: false }],
        ["an unknown key beside a listed one", { notifyNewPrograms: true, foo: true }],
        ["a non-boolean value", { notifyNewPrograms: "no" }],
        ["an array", [true]],
        ["null", null],
        ["a string", "off"],
    ])("refuses %s, writing nothing", async (_label, notificationSettings) => {
        const res = await patch({ notificationSettings });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(NOTIFICATION_SETTINGS_REFUSAL);
        expect(update).not.toHaveBeenCalled();
    });

    it("leaves the settings untouched when the PATCH omits them", async () => {
        const res = await patch({ name: "Me" });
        expect(res.status).toBe(200);
        expect(update.mock.calls[0][0].data.notificationSettings).toBeUndefined();
    });
});
