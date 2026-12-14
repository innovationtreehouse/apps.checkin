/** @jest-environment node */
const mockPrisma = {
    bulkSend: { findMany: jest.fn() },
    bulkSendItem: { findFirst: jest.fn(), count: jest.fn() },
    emailOutbox: { findUnique: jest.fn() },
};
jest.mock("@/lib/prisma", () => ({ __esModule: true, get default() { return mockPrisma; } }));

import { unfinishedSends, UNFINISHED_IDLE_MS } from "../unfinished";
import { sectionBadges, sectionTabBadge } from "@/components/navBadges";
import { SETTINGS } from "@/lib/nav/sections/settings";
import type { TodoCounts } from "@/lib/nav/todoCounts";

const NOW = new Date("2026-12-13T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

function send(startedAt: Date, lastOutboxAt: Date | null, queued = 30, total = 100) {
    mockPrisma.bulkSend.findMany.mockResolvedValue([{ id: 5, startedAt }]);
    mockPrisma.bulkSendItem.findFirst.mockResolvedValue(lastOutboxAt ? { id: 70 } : null);
    mockPrisma.emailOutbox.findUnique.mockResolvedValue(lastOutboxAt ? { createdAt: lastOutboxAt } : null);
    mockPrisma.bulkSendItem.count.mockImplementation(({ where }: { where: { status?: string } }) => Promise.resolve(where.status ? queued : total));
}

beforeEach(() => jest.clearAllMocks());

describe("unfinishedSends", () => {
    it("reports an idle unfinished send's items left and total", async () => {
        send(ago(2 * UNFINISHED_IDLE_MS), ago(UNFINISHED_IDLE_MS + 1000));
        expect(await unfinishedSends(NOW)).toEqual({ left: 30, total: 100 });
        expect(mockPrisma.bulkSend.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { completedAt: null, items: { some: { status: "queued" } } } }));
        expect(mockPrisma.emailOutbox.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { idempotencyKey: "outreach-item-70" } }));
    });

    it("reports a send started long ago that never sent a batch", async () => {
        send(ago(UNFINISHED_IDLE_MS + 1000), null);
        expect(await unfinishedSends(NOW)).toEqual({ left: 30, total: 100 });
    });

    it("is null for a send whose last batch is inside the idle window", async () => {
        send(ago(2 * UNFINISHED_IDLE_MS), ago(60_000));
        expect(await unfinishedSends(NOW)).toBeNull();
    });

    it("is null for a send started inside the idle window", async () => {
        send(ago(60_000), null);
        expect(await unfinishedSends(NOW)).toBeNull();
        expect(mockPrisma.bulkSendItem.findFirst).not.toHaveBeenCalled();
    });

    it("is null when no send is unfinished", async () => {
        mockPrisma.bulkSend.findMany.mockResolvedValue([]);
        expect(await unfinishedSends(NOW)).toBeNull();
    });
});

describe("Outreach reminder in the Settings nav", () => {
    const base: TodoCounts = { member: { household: [], programs: [], programsAwaitingFinance: 0 }, building: 0, buildingHousehold: 0, buildingReachable: true, activePrograms: 0 };
    const reminder = { count: 30, color: "orange", label: "A bulk email send is unfinished: 30 of 100 left" };

    it("shows on the Outreach tab and the Settings sidebar entry", () => {
        const counts: TodoCounts = { ...base, outreach: { left: 30, total: 100 } };
        expect(sectionTabBadge(SETTINGS.links, "/settings/outreach", counts)).toEqual(reminder);
        expect(sectionBadges(SETTINGS.href, SETTINGS.links, counts)).toContainEqual(reminder);
    });

    it("shows nothing without an unfinished send", () => {
        expect(sectionTabBadge(SETTINGS.links, "/settings/outreach", base)).toBeNull();
    });
});
