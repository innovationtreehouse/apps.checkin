import prisma from "@/lib/prisma";
import { ownRejectedProcessIds } from "@/lib/membership/review";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn() },
        orgMembershipProcess: { findMany: jest.fn() },
    },
}));

const db = prisma as unknown as {
    person: { findUnique: jest.Mock };
    orgMembershipProcess: { findMany: jest.Mock };
};

const personBgRow = (id: number, status: string | null) => ({
    id,
    subjectPersonId: 50 + id,
    subjectPerson: { household: status ? { orgMembership: { status } } : null },
    orgMembership: null,
    attestations: [{ result: "REJECT" }],
});

beforeEach(() => {
    jest.clearAllMocks();
    db.person.findUnique.mockResolvedValue({ id: 1, householdId: 10, roles: [{ role: "BG_REVIEWER" }] });
});

describe("ownRejectedProcessIds", () => {
    it("lists only check reviews, and leaves out those whose person's household is denied", async () => {
        db.orgMembershipProcess.findMany.mockResolvedValue([
            personBgRow(3, "ACTIVE"),
            personBgRow(4, "DENIED"),
            personBgRow(5, null),
        ]);

        await expect(ownRejectedProcessIds(1)).resolves.toEqual([3, 5]);
        expect(db.orgMembershipProcess.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { kind: "PERSON_BG", status: "BLOCKED", attestations: { some: { reviewerId: 1, result: "REJECT" } } },
        }));
    });

    it("judges a PERSON_BG by its subject's household, not a membership on the row", async () => {
        db.orgMembershipProcess.findMany.mockResolvedValue([
            { ...personBgRow(1, "ACTIVE"), orgMembership: { status: "DENIED" } },
        ]);

        await expect(ownRejectedProcessIds(1)).resolves.toEqual([1]);
    });

    it("leaves out a review two reviewers rejected, and keeps one they disagree about", async () => {
        db.orgMembershipProcess.findMany.mockResolvedValue([
            { ...personBgRow(1, "ACTIVE"), attestations: [{ result: "REJECT" }, { result: "REJECT" }] },
            { ...personBgRow(2, "ACTIVE"), attestations: [{ result: "APPROVE" }, { result: "REJECT" }] },
        ]);

        await expect(ownRejectedProcessIds(1)).resolves.toEqual([2]);
    });

    it("returns nothing for someone who is not a reviewer", async () => {
        db.person.findUnique.mockResolvedValue({ id: 1, householdId: 10, roles: [] });

        await expect(ownRejectedProcessIds(1)).resolves.toEqual([]);
        expect(db.orgMembershipProcess.findMany).not.toHaveBeenCalled();
    });
});
