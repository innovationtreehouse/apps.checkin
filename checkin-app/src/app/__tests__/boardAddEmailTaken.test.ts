/**
 * @jest-environment node
 *
 * The Board adds someone while another save takes an address the add uses: the early lookup finds
 * nobody, then the unique constraint refuses the write.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST } from "@/app/api/membership-ops/people/route";
import { logBackendError } from "@/lib/logger";
import { addPersonToHousehold, createPersonInHousehold } from "@/lib/person/householdCommands";
import { createInOwnHousehold } from "@/lib/person/ownHousehold";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/logger", () => ({ logBackendError: jest.fn(), logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { person: { findUnique: jest.fn() }, $transaction: jest.fn() },
}));
jest.mock("@/lib/appSettings", () => ({ ...jest.requireActual("@/lib/appSettings"), orgToday: jest.fn().mockResolvedValue(new Date("2026-12-12")) }));
jest.mock("@/lib/membership/boardDestination", () => ({ checkBoardDestination: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/membership/selfGrantGuard", () => ({ ...jest.requireActual("@/lib/membership/selfGrantGuard"), findSelfGrantRefusal: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/person/householdCommands", () => ({ addPersonToHousehold: jest.fn(), createPersonInHousehold: jest.fn() }));
jest.mock("@/lib/person/ownHousehold", () => ({ createInOwnHousehold: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileAndWarn: jest.fn().mockResolvedValue(null) }));

const KID = "kid@example.com";
const PARENT = "parent@example.com";
const HOUSEHOLD = 10;
const NEW_PARENT = { parentEmail: "Parent@Example.com", parentName: "New Parent", parentOver25: true };

const tx = { auditLog: { create: jest.fn() } };
/** The addresses on file, as the root client reads them. */
let onFile: Set<string>;

/** Makes `write` fail because `column` is taken; `taken` is the address someone else has just saved. */
const collides = (write: unknown, column: string, taken?: string) =>
    (write as jest.Mock).mockImplementationOnce(async () => {
        if (taken) onFile.add(taken);
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: [column] } });
    });

const add = (body: Record<string, unknown>): Promise<Response> =>
    POST(new Request("http://localhost/api/membership-ops/people", {
        method: "POST",
        body: JSON.stringify({ name: "Kid One", dob: "2015-01-01", ...body }),
    }) as unknown as NextRequest);

beforeEach(() => {
    jest.clearAllMocks();
    onFile = new Set();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 3, isBoardMember: true } });
    (prisma.person.findUnique as jest.Mock).mockImplementation(async ({ where }: { where: { email: string } }) =>
        onFile.has(where.email) ? { id: 7, householdId: HOUSEHOLD } : null);
    (prisma.$transaction as jest.Mock).mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    (createInOwnHousehold as jest.Mock).mockResolvedValue({ id: 500, householdId: 50, email: PARENT, name: "New Parent", ageToCome: null });
});

describe("the participant's email taken during the save", () => {
    const WAYS: [string, Record<string, unknown>, unknown][] = [
        ["with a household given", { householdId: HOUSEHOLD }, addPersonToHousehold],
        ["with a new parent", NEW_PARENT, createPersonInHousehold],
        ["with neither", {}, createInOwnHousehold],
    ];

    it.each(WAYS)("is refused on that email %s", async (_way, body, write) => {
        collides(write, "email", KID);

        const res = await add({ email: "Kid@Example.com", ...body });

        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "A participant with this email already exists", fields: ["email"] });
        expect(logBackendError).not.toHaveBeenCalled();
    });
});

describe("a new parent's email taken during the save", () => {
    const PARTICIPANTS: [string, Record<string, unknown>][] = [
        ["has an email", { email: KID }],
        ["has none", {}],
    ];

    it.each(PARTICIPANTS)("is refused on the parent's email when the participant %s", async (_which, body) => {
        collides(createInOwnHousehold, "email", PARENT);

        const res = await add({ ...NEW_PARENT, ...body });

        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
            error: "Someone with this parent's email was just added. Try again to add the participant to their household.",
            fields: ["parentEmail"],
        });
        expect(logBackendError).not.toHaveBeenCalled();
    });
});

describe("any other collision is a server error", () => {
    const expectServerError = async (res: Response) => {
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "Failed to create participant" });
        expect(logBackendError).toHaveBeenCalledTimes(1);
    };

    it("on another column", async () => {
        collides(createInOwnHousehold, "googleId", KID);

        await expectServerError(await add({ email: KID, ...NEW_PARENT }));
    });

    it("on an email no longer on file, when the parent already was", async () => {
        onFile.add(PARENT);
        collides(addPersonToHousehold, "email");

        await expectServerError(await add({ email: KID, parentEmail: PARENT }));
    });
});
