/**
 * @jest-environment node
 *
 * The eligible-participants search marks the viewer and their household, whom the
 * server refuses to let them add, and sends no household id.
 */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { GET } from "@/app/api/programs/[id]/eligible-participants/route";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        program: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
        programVolunteer: { findMany: jest.fn().mockResolvedValue([]) },
        programAdministrator: { findMany: jest.fn().mockResolvedValue([]) },
        programParticipant: { findMany: jest.fn().mockResolvedValue([]) },
        person: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
        visit: { findMany: jest.fn().mockResolvedValue([]) },
        event: { findMany: jest.fn().mockResolvedValue([]) },
    },
}));

const VIEWER = 1;
const RELATIVE = 2;
const OUTSIDER = 3;

const db = prisma as unknown as { program: { findUnique: jest.Mock }; person: { findUnique: jest.Mock; findMany: jest.Mock } };
const candidate = (id: number, householdId: number) => ({ id, name: `Person ${id}`, householdId, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });

beforeEach(() => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: VIEWER, isSysadmin: false, isBoardMember: true, isKeyholder: false, isFinance: false } });
    db.program.findUnique.mockResolvedValue({ id: 100, orgMemberOnly: false, minAge: null, maxAge: null, startAt: new Date("2026-09-01T00:00:00Z") });
    db.person.findMany.mockResolvedValue([candidate(VIEWER, 10), candidate(RELATIVE, 10), candidate(OUTSIDER, 20)]);
});

async function search() {
    const res = await GET(new Request("http://localhost/api/programs/100/eligible-participants?q=Person") as never, { params: Promise.resolve({ id: "100" }) });
    expect(res.status).toBe(200);
    return (await res.json()).members;
}

it("marks the viewer and a household member, and not someone else", async () => {
    db.person.findUnique.mockResolvedValue({ householdId: 10 });
    expect(await search()).toEqual([
        { id: VIEWER, name: "Person 1", ageWarning: null, ownHousehold: true },
        { id: RELATIVE, name: "Person 2", ageWarning: null, ownHousehold: true },
        { id: OUTSIDER, name: "Person 3", ageWarning: null, ownHousehold: false },
    ]);
});

it("marks everyone when the viewer's household can't be resolved", async () => {
    db.person.findUnique.mockResolvedValue(null);
    expect((await search()).map((m: { ownHousehold: boolean }) => m.ownHousehold)).toEqual([true, true, true]);
});
