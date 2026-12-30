/**
 * @jest-environment node
 */
/** What a lead is told when their household settings cannot be saved. */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/household/settings/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn().mockResolvedValue({ householdId: 7, isHouseholdLead: true }) },
        $transaction: jest.fn(),
    },
}));

it("answers an unexpected failure without its details, and never as saved", async () => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 5 } });
    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("database went away"));

    const res = await PATCH(new Request("http://localhost/api/household/settings", {
        method: "PATCH",
        body: JSON.stringify({ line1: "1 New St", city: "Anytown", state: "CA", postalCode: "90210" }),
    }));

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Server Error" });
});
