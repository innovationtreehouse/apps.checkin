/**
 * @jest-environment node
 *
 * viewerConflicts decides, on the server, whether the conflict rule bars the
 * viewer from each link in one of the board's lists, matching the viewer's household
 * contacts the page itself never receives.
 */
import prisma from "@/lib/prisma";
import { BOARD_QUEUE_WHERE, boardListWhere, parseBoardList, viewerConflicts } from "@/lib/trusted-adult/boardQueue";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { person: { findUnique: jest.fn() }, trustedAdult: { findMany: jest.fn() } },
}));

const VIEWER = 1;
const link = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    householdId: 50,
    trustedAdultPersonId: null,
    trustedAdultEmail: null,
    trustedAdultPhone: null,
    trustedAdultPerson: null,
    reviews: [],
    ...over,
});

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({
        householdId: 10,
        household: { householdMembers: [{ email: "Spouse@Example.com", phone: null }, { email: null, phone: "555-555-1234" }] },
    });
});

it("flags a link whose adult shares an email or phone with someone in the viewer's household", async () => {
    (prisma.trustedAdult.findMany as jest.Mock).mockResolvedValue([
        link(1, { trustedAdultEmail: "spouse@example.com" }),
        link(2, { trustedAdultPhone: "+1 (555) 555-1234" }),
        link(3, { trustedAdultEmail: "friend@example.com" }),
        link(4, { reviews: [{ proposedEmail: "spouse@example.com", proposedPhone: null }] }),
        link(5, { householdId: 10 }),
    ]);

    expect(await viewerConflicts(VIEWER, "queue")).toEqual([
        { trustedAdultId: 1, conflict: true },
        { trustedAdultId: 2, conflict: true },
        { trustedAdultId: 3, conflict: false },
        { trustedAdultId: 4, conflict: true },
        { trustedAdultId: 5, conflict: true },
    ]);
    expect(prisma.trustedAdult.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: BOARD_QUEUE_WHERE }));
});

it("flags nothing by contact for a viewer with no household", async () => {
    (prisma.person.findUnique as jest.Mock).mockResolvedValue({ householdId: null, household: null });
    (prisma.trustedAdult.findMany as jest.Mock).mockResolvedValue([link(1, { trustedAdultEmail: "spouse@example.com" })]);

    expect(await viewerConflicts(VIEWER, "queue")).toEqual([{ trustedAdultId: 1, conflict: false }]);
});

it("reads no list value as the queue, and refuses a value it does not know", () => {
    expect(parseBoardList(null)).toBe("queue");
    expect(parseBoardList("decided")).toBe("decided");
    expect(parseBoardList("queue")).toBeNull();
    expect(parseBoardList("")).toBeNull();
});

describe("the decided list", () => {
    const latest = (id: number, status: string) => ({ id, reviews: [{ status }] });

    it("holds the links whose latest review is approved or denied, and none the queue holds", async () => {
        (prisma.trustedAdult.findMany as jest.Mock).mockResolvedValue([latest(1, "APPROVED"), latest(2, "DENIED"), latest(3, "REVOKED"), latest(4, "SUPERSEDED")]);

        expect(await boardListWhere("decided")).toEqual({
            household: { archivedAt: null },
            reviews: { some: { status: { in: ["APPROVED", "DENIED"] } }, none: BOARD_QUEUE_WHERE.reviews.some },
            id: { in: [1, 2] },
        });
        expect((prisma.trustedAdult.findMany as jest.Mock).mock.calls[0][0].select.reviews).toMatchObject({ orderBy: { id: "desc" }, take: 1 });
    });

    it("gets a conflict answer for each of its links", async () => {
        (prisma.trustedAdult.findMany as jest.Mock)
            .mockResolvedValueOnce([latest(1, "APPROVED"), latest(2, "DENIED")])
            .mockResolvedValueOnce([link(1, { trustedAdultEmail: "spouse@example.com" }), link(2)]);

        expect(await viewerConflicts(VIEWER, "decided")).toEqual([
            { trustedAdultId: 1, conflict: true },
            { trustedAdultId: 2, conflict: false },
        ]);
        expect(prisma.trustedAdult.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: [1, 2] } }) }));
    });
});
