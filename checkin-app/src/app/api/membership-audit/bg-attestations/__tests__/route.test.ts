/**
 * @jest-environment node
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { ownHouseholdProcesses } from "@/lib/membership/ownHouseholdReviews";
import { GET } from "../route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/membership/ownHouseholdReviews", () => ({ ownHouseholdProcesses: jest.fn() }));
jest.mock("@/lib/household/archived", () => ({
    ...jest.requireActual("@/lib/household/archived"),
    withArchivedHouseholds: (read: (tx: unknown) => unknown) => read(jest.requireMock("@/lib/prisma").default),
}));

it("leaves the decisions about the viewer's own household out of the list", async () => {
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 5, isBoardMember: true } });
    jest.mocked(ownHouseholdProcesses).mockResolvedValue({ householdId: 7, reviews: [31], all: [31, 32] });
    const findMany = jest.fn().mockResolvedValue([]);
    prisma.backgroundCheckAttestation.findMany = findMany;
    const res = await GET(new Request("http://localhost/api/membership-audit/bg-attestations") as NextRequest, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
    expect(ownHouseholdProcesses).toHaveBeenCalledWith(prisma, 5);
    expect(findMany.mock.calls[0][0].where).toEqual({ processId: { notIn: [31, 32] } });
});
