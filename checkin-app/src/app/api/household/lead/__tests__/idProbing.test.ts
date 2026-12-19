/**
 * @jest-environment node
 *
 * A caller outside the Board and sysadmins gets the same answer for a person id that
 * does not exist as for one in another household, so the route never shows which ids exist.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { DELETE, POST } from "@/app/api/household/lead/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        $transaction: jest.fn(),
    },
}));

const ME = 1;
const ELSEWHERE = 3;
const MISSING = 999;

function setUp(caller: { isSysadmin?: boolean; isHouseholdLead?: boolean }) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME } });
    (prisma.person.findUnique as jest.Mock).mockImplementation(({ where }) => Promise.resolve(
        where.id === ME ? { isSysadmin: false, isBoardMember: false, isHouseholdLead: false, ...caller, householdId: 10 }
            : where.id === ELSEWHERE ? { id: ELSEWHERE, householdId: 20, isHouseholdLead: true }
                : null));
}

const call = (handler: typeof POST, personId: number) => handler(new Request("http://localhost/api/household/lead", {
    method: "POST",
    body: JSON.stringify({ personId }),
}) as unknown as NextRequest);

beforeEach(() => jest.clearAllMocks());

describe.each([["POST", POST], ["DELETE", DELETE]])("%s /api/household/lead", (_verb, handler) => {
    it.each([
        ["a household lead", { isHouseholdLead: true }],
        ["a member who leads nothing", {}],
    ])("answers %s the same for a missing id and another household's person", async (_who, caller) => {
        setUp(caller);
        const missing = await call(handler, MISSING);
        const elsewhere = await call(handler, ELSEWHERE);
        expect(missing.status).toBe(403);
        expect(elsewhere.status).toBe(403);
        expect(await missing.json()).toEqual(await elsewhere.json());
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("tells a sysadmin the id does not exist", async () => {
        setUp({ isSysadmin: true });
        expect((await call(handler, MISSING)).status).toBe(404);
    });
});
