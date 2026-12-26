/**
 * @jest-environment node
 *
 * Only a known adult asks for a payment plan on their own place. Anyone else is
 * refused, and told who must act: a household lead, or they themselves when they may
 * set their own age.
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
        person: { findMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
    },
}));
jest.mock("@/lib/shopify/stock", () => ({ changeProgramStockWith: jest.fn(), StockNotRecordedError: class extends Error {} }));

const SELF = 2;
const OTHER_LEAD = 1;

const yearsAgo = (years: number) => {
    const d = new Date();
    d.setUTCFullYear(d.getUTCFullYear() - years);
    return d;
};

/** Asks for a payment plan on the caller's own place, in a household led by `leadIds`. */
async function askForSelf(dateOfBirth: Date | null, leadIds: number[], householdId: number | null = 5) {
    jest.mocked(prisma.boardSettings.findUnique).mockResolvedValue(null as never);
    jest.mocked(prisma.person.findMany).mockResolvedValue(leadIds.map((id) => ({ id })) as never);
    jest.mocked(prisma.programParticipant.findUnique).mockResolvedValue({
        programId: 10, personId: SELF, status: "PENDING", inventoryHeldAt: null, feeHelpRequest: "NONE",
        person: { id: SELF, name: "Robin", householdId, dateOfBirth, isDeclaredAdult: false, ageToCome: null },
        program: { id: 10, name: "Robotics" },
    } as never);

    return (POST as unknown as (req: NextRequest, ctx: unknown) => Promise<Response>)(
        new Request("http://localhost/api/programs/10/request-payment-plan", {
            method: "POST",
            body: JSON.stringify({ personId: SELF, kind: "PAYMENT_PLAN" }),
        }) as unknown as NextRequest,
        { params: Promise.resolve({ id: "10" }) },
    );
}

async function expectRefused(res: Response, message: string) {
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(message);
    expect(changeProgramStockWith).not.toHaveBeenCalled();
    expect(prisma.programParticipant.updateMany).not.toHaveBeenCalled();
}

it.each([
    ["a known youth", yearsAgo(10), "A household lead must request a payment plan for a participant under 18."],
    ["an unknown age", null, "A household lead must add your date of birth before you can request a payment plan."],
])("refuses %s asking for their own place, writing nothing", async (_who, dateOfBirth, message) => {
    await expectRefused(await askForSelf(dateOfBirth, [OTHER_LEAD]), message);
});

it.each([
    ["a household lead", [OTHER_LEAD, SELF], 5],
    ["a member of a household with no lead", [], 5],
    ["someone with no household", [], null],
])("tells %s of unknown age to add their own", async (_who, leadIds, householdId) => {
    await expectRefused(await askForSelf(null, leadIds, householdId),
        "Add your date of birth (or confirm you are over 25) before requesting a payment plan.");
});
