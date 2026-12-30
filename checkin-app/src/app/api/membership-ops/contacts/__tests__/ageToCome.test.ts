/**
 * @jest-environment node
 *
 * A contact may be added as an adult whose exact age is to come, never as a child: they lead
 * a household of their own. Their address may be on the organization's own domain.
 */

import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { createParticipantWithHousehold } from "@/lib/auth-options";
import { ORG_DOMAIN } from "@/lib/config";
import { AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";
import { POST } from "../route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {}, createParticipantWithHousehold: jest.fn() }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn(), logger: { error: jest.fn() } }));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
        $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn({ auditLog: { create: jest.fn() } })),
    },
}));

const create = createParticipantWithHousehold as jest.Mock;
const post = (body: Record<string, unknown>) =>
    POST(new Request("http://localhost/api/membership-ops/contacts", { method: "POST", body: JSON.stringify({ name: "Ada", email: "ada@example.com", ...body }) }) as unknown as NextRequest);

beforeEach(() => {
    jest.clearAllMocks();
    create.mockResolvedValue({ id: 5, householdId: 6, name: "Ada", email: "ada@example.com" });
    (prisma.person.findUnique as jest.Mock).mockResolvedValue(null);
});

describe.each([
    ["the Board", { isBoardMember: true }],
    ["operations", { isOperations: true }],
])("POST /api/membership-ops/contacts by %s", (_label, role) => {
    beforeEach(() => (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, ...role } }));

    it("adds an adult whose exact age is to come, answering without the age group", async () => {
        expect((await post({ ageToCome: "ADULT" })).status).toBe(200);
        expect(create).toHaveBeenCalledWith({ name: "Ada", email: "ada@example.com", ageToCome: "ADULT" }, { actor: { actorId: 1, actorSystem: null }, cause: "contact_add" }, expect.anything());
        expect(prisma.person.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({ omit: { dateOfBirth: true, ageToCome: true } }));
    });

    it("adds a contact whose address is on the organization's own domain", async () => {
        const email = `front-desk@${ORG_DOMAIN}`;
        expect((await post({ email, over25: true })).status).toBe(200);
        expect(create).toHaveBeenCalledWith(expect.objectContaining({ email }), expect.anything(), expect.anything());
    });

    it.each([["a child", { ageToCome: "CHILD" }], ["no age at all", {}]])("refuses %s, creating nothing", async (_case, body) => {
        const res = await post(body);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(AGE_REQUIRED_REFUSAL);
        expect(create).not.toHaveBeenCalled();
    });
});
