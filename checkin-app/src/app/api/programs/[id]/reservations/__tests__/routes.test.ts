/**
 * @jest-environment node
 *
 * The reservation routes hand the service the right runs, people and actor, and
 * refuse a malformed request before reaching it. Admission runs for real.
 */
import type { NextRequest } from "next/server";
import { getServerSession } from "next-auth/next";
import { declineReservation, movePlace, reservePlaces, unreservePlace } from "@/lib/programs/reservations";
import { POST as reserve } from "../route";
import { DELETE as unreserve } from "../[personId]/route";
import { POST as move } from "../[personId]/move/route";
import { POST as decline } from "../[personId]/decline/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        program: { findMany: jest.fn().mockResolvedValue([]) },
        programVolunteer: { findMany: jest.fn().mockResolvedValue([]) },
        programAdministrator: { findMany: jest.fn().mockResolvedValue([]) },
        programParticipant: { findMany: jest.fn().mockResolvedValue([]) },
        person: { findMany: jest.fn().mockResolvedValue([]) },
    },
}));
jest.mock("@/lib/programs/reservations", () => ({
    reservePlaces: jest.fn(),
    unreservePlace: jest.fn(),
    movePlace: jest.fn(),
    declineReservation: jest.fn(),
    confirmReservation: jest.fn(),
}));

const BOARD = 1;
const RUN = 5;
const OLD_RUN = 3;
const PERSON = 20;
const batch = { programId: RUN, reserved: 1, confirmationDeadline: null, insideReminderWindow: false };

type Route = (req: NextRequest, ctx: { params: Promise<{ id: string; personId: string }> }) => Promise<Response>;

const call = (route: unknown, method: string, { id = String(RUN), body }: { id?: string; body?: object } = {}) => (route as Route)(
    new Request(`http://localhost/api/programs/${id}/reservations`, { method, ...(body && { body: JSON.stringify(body) }) }) as unknown as NextRequest,
    { params: Promise.resolve({ id, personId: String(PERSON) }) },
);
const signIn = (user: Record<string, unknown>) =>
    jest.mocked(getServerSession).mockResolvedValue({ user: { householdId: 9, isSysadmin: false, isBoardMember: false, ...user } });

beforeEach(() => {
    jest.clearAllMocks();
    signIn({ id: BOARD, isBoardMember: true });
    jest.mocked(reservePlaces).mockResolvedValue(batch);
    jest.mocked(movePlace).mockResolvedValue(batch);
});

it("moves a place from the run in the body to the run in the path", async () => {
    expect((await call(move, "POST", { body: { fromProgramId: OLD_RUN } })).status).toBe(200);
    expect(movePlace).toHaveBeenCalledWith(OLD_RUN, RUN, PERSON, BOARD);
});

it.each([
    ["one person", { personId: PERSON }, [PERSON]],
    ["a list of people", { personIds: [PERSON, 21] }, [PERSON, 21]],
])("reserves for %s", async (_label, body, people) => {
    expect((await call(reserve, "POST", { body })).status).toBe(200);
    expect(reservePlaces).toHaveBeenCalledWith(RUN, people, BOARD);
});

it.each([
    ["nobody", {}],
    ["a person id that is not a number", { personId: "20" }],
    ["a list with a bad id in it", { personIds: [PERSON, 0] }],
])("refuses a reservation naming %s, reserving nobody", async (_label, body) => {
    expect((await call(reserve, "POST", { body })).status).toBe(400);
    expect(reservePlaces).not.toHaveBeenCalled();
});

it("unreserves in the caller's name", async () => {
    expect((await call(unreserve, "DELETE")).status).toBe(200);
    expect(unreservePlace).toHaveBeenCalledWith(RUN, PERSON, BOARD);
});

it("lets an adult decline their own place", async () => {
    signIn({ id: PERSON, ageBand: "adult" });
    expect((await call(decline, "POST")).status).toBe(200);
    expect(declineReservation).toHaveBeenCalledWith(RUN, PERSON, { id: PERSON });
});

it("refuses someone with no part in the run, reserving and removing nothing", async () => {
    signIn({ id: 99 });
    expect((await call(reserve, "POST", { body: { personId: PERSON } })).status).toBe(403);
    expect((await call(unreserve, "DELETE")).status).toBe(403);
    expect(reservePlaces).not.toHaveBeenCalled();
    expect(unreservePlace).not.toHaveBeenCalled();
});

it.each(["12abc", "2147483648"])("refuses program id %s with a 400", async (id) => {
    expect((await call(unreserve, "DELETE", { id })).status).toBe(400);
    expect(unreservePlace).not.toHaveBeenCalled();
});
