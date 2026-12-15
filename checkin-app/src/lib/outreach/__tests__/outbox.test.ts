/** @jest-environment node */
const mockPrisma = {
    emailOutbox: { findUnique: jest.fn() },
    bulkSendItem: { findUnique: jest.fn() },
    person: { findUnique: jest.fn(), count: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, get default() { return mockPrisma; } }));
const mockAudience = jest.fn<Promise<object>, [string, Date]>();
jest.mock("@/lib/outreach/recipients", () => ({ outreachAudienceAt: (emailType: string, now: Date) => mockAudience(emailType, now) }));

import { outreachNotOwed, outreachOutboxKey } from "../outbox";

function outreachRow(membership: string | null, inAudience = true) {
    mockPrisma.emailOutbox.findUnique.mockResolvedValue({ idempotencyKey: outreachOutboxKey(7) });
    mockPrisma.bulkSendItem.findUnique.mockResolvedValue({ personId: 70, bulkSend: { emailType: "reminder" } });
    mockPrisma.person.findUnique.mockResolvedValue({ name: "Lee", household: membership === null ? null : { orgMembership: { status: membership } } });
    mockPrisma.person.count.mockResolvedValue(inAudience ? 1 : 0);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockAudience.mockResolvedValue({ isHouseholdLead: true });
});

describe("outreachNotOwed", () => {
    it("is null for an outreach message whose recipient still passes the send-time checks", async () => {
        outreachRow("ACTIVE");
        expect(await outreachNotOwed("3")).toBeNull();
        expect(mockPrisma.bulkSendItem.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7 } }));
        expect(mockAudience).toHaveBeenCalledWith("reminder", expect.any(Date));
    });

    it.each([
        ["a denied household", "DENIED", true, "The household was denied"],
        ["a household archived away", null, true, "The household was denied"],
        ["a household no longer a member", "LAPSED", true, "The household is no longer a Treehouse Member"],
        ["a recipient who left the audience", "ACTIVE", false, "The recipient has left this send's audience"],
    ] as const)("says why for %s", async (_who, membership, inAudience, reason) => {
        outreachRow(membership, inAudience);
        expect(await outreachNotOwed("3")).toBe(reason);
    });

    it("is null for any email that is not an outreach message, or an id that names no row", async () => {
        mockPrisma.emailOutbox.findUnique.mockResolvedValue({ idempotencyKey: "outbox-abc" });
        expect(await outreachNotOwed("3")).toBeNull();
        mockPrisma.emailOutbox.findUnique.mockResolvedValue(null);
        expect(await outreachNotOwed("4")).toBeNull();
        expect(await outreachNotOwed("abc")).toBeNull();
        expect(mockPrisma.bulkSendItem.findUnique).not.toHaveBeenCalled();
    });
});
