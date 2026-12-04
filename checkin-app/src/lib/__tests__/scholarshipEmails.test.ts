import prisma from "@/lib/prisma";
import { resolveScholarshipRecipients, enqueueReviewTeam, enqueueScholarshipAck } from "../scholarshipEmails";
import { enqueueToEach, enqueueToList } from "@/lib/emailOutbox";
import type { DbClient } from "@/lib/db-client";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        person: { findMany: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
    },
}));

jest.mock("@/lib/emailOutbox", () => ({
    enqueueToEach: jest.fn().mockResolvedValue([11, 12]),
    enqueueToList: jest.fn().mockResolvedValue(7),
}));

const DB = {} as DbClient;

afterEach(() => {
    jest.clearAllMocks();
});

describe("resolveScholarshipRecipients", () => {
    it("leads-only when no alsoPersonId", async () => {
        (prisma.person.findMany as jest.Mock).mockResolvedValue([
            { email: "lead@x.org", notificationSettings: null },
        ]);

        const result = await resolveScholarshipRecipients(1);

        expect(prisma.person.findMany).toHaveBeenCalledWith({
            where: { householdId: 1, isHouseholdLead: true },
            select: { email: true, notificationSettings: true },
        });
        expect(result).toEqual([{ email: "lead@x.org", settings: null }]);
    });

    it("leads ∪ extra person when alsoPersonId is given", async () => {
        (prisma.person.findMany as jest.Mock).mockResolvedValue([
            { email: "lead@x.org", notificationSettings: null },
            { email: "kid@x.org", notificationSettings: null },
        ]);

        const result = await resolveScholarshipRecipients(1, 42);

        expect(prisma.person.findMany).toHaveBeenCalledWith({
            where: { householdId: 1, OR: [{ isHouseholdLead: true }, { id: 42 }] },
            select: { email: true, notificationSettings: true },
        });
        expect(result.map((r) => r.email).sort()).toEqual(["kid@x.org", "lead@x.org"]);
    });

    it("dedupes when the extra person is a lead (same email → one entry)", async () => {
        (prisma.person.findMany as jest.Mock).mockResolvedValue([
            { email: "Lead@X.org", notificationSettings: null },
            { email: "lead@x.org", notificationSettings: { someOtherPreference: false } },
        ]);

        const result = await resolveScholarshipRecipients(1, 42);

        expect(result).toHaveLength(1);
        expect(result[0].email).toBe("Lead@X.org"); // first-seen entry kept
    });

    it("a null-email child drops out (covered by leads)", async () => {
        (prisma.person.findMany as jest.Mock).mockResolvedValue([
            { email: "lead@x.org", notificationSettings: null },
            { email: null, notificationSettings: null },
        ]);

        const result = await resolveScholarshipRecipients(1, 42);

        expect(result).toEqual([{ email: "lead@x.org", settings: null }]);
    });

    it("swallows a prisma error and returns []", async () => {
        (prisma.person.findMany as jest.Mock).mockRejectedValue(new Error("db down"));

        const result = await resolveScholarshipRecipients(1);

        expect(result).toEqual([]);
    });
});

describe("enqueueScholarshipAck", () => {
    it("ungated: writes one email per resolved recipient, whatever their notificationSettings", async () => {
        const recipients = [
            { email: "opted-out@x.org", settings: { someOtherPreference: false } },
            { email: "default-on@x.org", settings: null },
        ];

        await expect(enqueueScholarshipAck(DB, recipients, "scholarship.ackMembership", {}, "the leads of household #1")).resolves.toEqual([11, 12]);

        expect(enqueueToEach).toHaveBeenCalledWith(DB, ["opted-out@x.org", "default-on@x.org"], "scholarship.ackMembership", {}, "the leads of household #1");
    });
});

describe("enqueueReviewTeam", () => {
    const REVIEW_CTX = { householdId: "42", requestKind: "Payment plan", actionLink: "https://x.org/review" };

    it("writes to the finance list alone, through the caller's client", async () => {
        await expect(enqueueReviewTeam(DB, "scholarship.membershipReview", REVIEW_CTX)).resolves.toEqual([7]);

        expect(enqueueToList).toHaveBeenCalledWith(DB, "finance", "scholarship.membershipReview", REVIEW_CTX);
        expect(prisma.person.findMany).not.toHaveBeenCalled();
    });
});
