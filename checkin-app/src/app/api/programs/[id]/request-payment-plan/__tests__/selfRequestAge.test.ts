/**
 * @jest-environment node
 *
 * Only a known adult asks for a payment plan on their own place. Anyone else is
 * refused with what a household lead must do.
 */
import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { changeProgramStockWith } from "@/lib/shopify/stock";
import { POST } from "../route";

jest.mock("@/lib/auth", () => ({
    withAuth: (_o: unknown, h: (req: unknown, auth: unknown, ctx: unknown) => unknown) =>
        (req: unknown, ctx: unknown) => h(req, { type: "session", user: { id: 2, isSysadmin: false, isBoardMember: false } }, ctx),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        programParticipant: { findUnique: jest.fn(), updateMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
    },
}));
jest.mock("@/lib/shopify/stock", () => ({ changeProgramStockWith: jest.fn(), StockNotRecordedError: class extends Error {} }));

const SELF = 2;

const yearsAgo = (years: number) => {
    const d = new Date();
    d.setUTCFullYear(d.getUTCFullYear() - years);
    return d;
};

it.each([
    ["a known youth", yearsAgo(10), "A household lead must request a payment plan for a participant under 18."],
    ["an unknown age", null, "A household lead must add your date of birth before you can request a payment plan."],
])("refuses %s asking for their own place, writing nothing", async (_who, dateOfBirth, message) => {
    jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue(null as never);
    jest.mocked(prisma.programParticipant.findUnique).mockResolvedValue({
        programId: 10, personId: SELF, status: "PENDING", inventoryHeldAt: null, feeHelpRequest: "NONE",
        person: { id: SELF, name: "Robin", householdId: 5, dateOfBirth, isDeclaredAdult: false, ageToCome: null },
        program: { id: 10, name: "Robotics" },
    } as never);

    const res = await (POST as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
        new Request("http://localhost/api/programs/10/request-payment-plan", {
            method: "POST",
            body: JSON.stringify({ personId: SELF, kind: "PAYMENT_PLAN" }),
        }) as unknown as NextRequest,
        { params: Promise.resolve({ id: "10" }) },
    );

    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(message);
    expect(changeProgramStockWith).not.toHaveBeenCalled();
    expect(prisma.programParticipant.updateMany).not.toHaveBeenCalled();
});
