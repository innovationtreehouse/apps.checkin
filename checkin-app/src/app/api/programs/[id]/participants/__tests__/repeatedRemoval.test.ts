/**
 * @jest-environment node
 */
import { DELETE, POST } from "@/app/api/programs/[id]/participants/route";
import { ALREADY_ENROLLED, enrollParticipant, exitParticipant } from "@/lib/programs/participantEnrollment";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/programs/participantEnrollment", () => ({ exitParticipant: jest.fn(), enrollParticipant: jest.fn(), ALREADY_ENROLLED: "Already enrolled." }));
jest.mock("@/lib/auth", () => ({
    withAuth: (_o: unknown, h: (req: unknown, auth: unknown, ctx: unknown) => unknown) =>
        (req: unknown, ctx: unknown) => h(req, { type: "session", user: { id: 1, isBoardMember: true, isSysadmin: false } }, ctx),
}));

it("answers a second removal of the same person as done, not as an error", async () => {
    jest.mocked(exitParticipant).mockRejectedValue(Object.assign(new Error("not found"), { code: "P2025" }));
    const res = await DELETE(
        new Request("http://x/api/programs/1/participants", { method: "DELETE", body: JSON.stringify({ personId: 5 }) }) as never,
        { params: Promise.resolve({ id: "1" }) },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, idempotent: true });
});

it("answers the second of two enrollments racing for one place as already enrolled", async () => {
    jest.mocked(enrollParticipant).mockRejectedValue(Object.assign(new Error("unique violation"), { code: "P2002" }));
    const res = await POST(
        new Request("http://x/api/programs/1/participants", { method: "POST", body: JSON.stringify({ personId: 5 }) }) as never,
        { params: Promise.resolve({ id: "1" }) },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: ALREADY_ENROLLED });
});
