/**
 * @jest-environment node
 *
 * The profile PATCH stores notification settings only when every key is an
 * email kind the Communication page lists, set to a boolean. A youth may save
 * their own settings and nothing else.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/profile/route";
import { NOTIFICATION_SETTINGS_REFUSAL } from "@/lib/person/notificationSettings";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() } }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]) }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileHouseholdConflicts: jest.fn() }));
const tx = {
    $queryRaw: jest.fn(),
    person: { findUnique: jest.fn(), update: jest.fn() },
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
    tx.person.findUnique.mockImplementation((args) => findMe(args));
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

describe("PATCH /api/profile — a youth", () => {
    const settings = { notifyNewPrograms: false };

    describe.each([
        ["with a birth date under 18", { dateOfBirth: new Date(new Date().getFullYear() - 14, 0, 1), isDeclaredAdult: false, ageToCome: null }],
        ["recorded as a child whose birth date is to come", { dateOfBirth: null, isDeclaredAdult: false, ageToCome: "CHILD" }],
    ])("%s", (_label, age) => {
        beforeEach(() => findMe.mockResolvedValue({ ...age, householdId: null }));

        it("saves their own notification settings and nothing else", async () => {
            expect((await patch({ notificationSettings: settings })).status).toBe(200);
            expect(update).toHaveBeenCalledTimes(1);
            const { where, data } = update.mock.calls[0][0];
            expect(where).toEqual({ id: 3 });
            expect(JSON.parse(JSON.stringify(data))).toEqual({ notificationSettings: settings });
        });

        it.each([
            ["a name", { name: "Me" }],
            ["a phone", { phone: "555-555-2000" }],
            ["a birth date", { dob: "1990-01-01" }],
            ["a name with a choice", { name: "Me", notificationSettings: settings }],
            ["a phone with a choice", { phone: "555-555-2000", notificationSettings: settings }],
            ["a birth date with a choice", { dob: "1990-01-01", notificationSettings: settings }],
            ["nothing", {}],
        ])("is refused whole when sending %s", async (_field, body) => {
            const res = await patch(body);
            expect(res.status).toBe(403);
            expect((await res.json()).error).toBe("Youth profiles are read-only.");
            expect(update).not.toHaveBeenCalled();
        });

        it("is refused a setting the page does not list", async () => {
            expect((await patch({ notificationSettings: { foo: true } })).status).toBe(400);
            expect(update).not.toHaveBeenCalled();
        });
    });

    it("does not limit an adult, who saves a name and a choice together", async () => {
        expect((await patch({ name: "Me", notificationSettings: settings })).status).toBe(200);
        expect(update.mock.calls[0][0].data).toMatchObject({ name: "Me", notificationSettings: settings });
    });
});
