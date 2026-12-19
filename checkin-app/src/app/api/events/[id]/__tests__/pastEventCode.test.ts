/**
 * @jest-environment node
 *
 * Rescheduling a session that has ended is refused with a stable code beside the message.
 */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/events/[id]/route";
import { PAST_EVENT_CODE } from "@/lib/programs/eventRefusalCodes";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        event: { findUnique: jest.fn() },
        person: { findFirst: jest.fn() },
    },
}));
jest.mock("@/lib/orgMembership", () => ({
    isActiveOrgMember: jest.fn(async () => true),
    isMembershipFeeSettled: jest.fn(async () => true),
    isMembershipFeeSettledThrough: jest.fn(async () => true),
    programCoverageDate: jest.fn(async () => new Date("2026-12-31T00:00:00Z")),
}));

const EVENT_ID = 200;
const ended = {
    id: EVENT_ID, programId: 100, name: "Session 1", recurringGroupId: null,
    startAt: new Date("2020-01-01T10:00:00Z"), endAt: new Date("2020-01-01T12:00:00Z"),
    program: { id: 100, leadMentorId: 10, volunteers: [] },
};

it("answers 400 with the past-event code when the session has ended", async () => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, householdId: 9, isSysadmin: true, isBoardMember: false, isKeyholder: false } });
    (prisma.person.findFirst as jest.Mock).mockResolvedValue({ householdId: 9 });
    (prisma.event.findUnique as jest.Mock).mockResolvedValue(ended);

    const res = await PATCH(
        new Request(`http://localhost/api/events/${EVENT_ID}`, { method: "PATCH", body: JSON.stringify({ action: "editTime" }) }) as never,
        { params: Promise.resolve({ id: String(EVENT_ID) }) },
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Cannot edit a past event", code: PAST_EVENT_CODE });
});
