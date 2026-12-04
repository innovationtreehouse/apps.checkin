/**
 * @jest-environment node
 *
 * viewerConflicts decides, on the server, whether the conflict rule bars the
 * viewer from each link in the board's queue, matching the viewer's household
 * contacts the page itself never receives.
 */
import prisma from "@/lib/prisma";
import { BOARD_QUEUE_WHERE, viewerConflicts } from "@/lib/trusted-adult/boardQueue";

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

    expect(await viewerConflicts(VIEWER)).toEqual([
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

    expect(await viewerConflicts(VIEWER)).toEqual([{ trustedAdultId: 1, conflict: false }]);
});
