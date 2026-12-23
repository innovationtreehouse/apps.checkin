import prisma from "@/lib/prisma";
import { positionHeldWhere, programAttachedWhere, recentProgramWhere } from "../filters";
import { peopleWithoutAccount } from "../withoutAccount";
import { calendarDayIn } from "@/lib/time";

describe("recentProgramWhere", () => {
    it("bounds the program window by the day it is given", () => {
        expect(recentProgramWhere(new Date("2026-11-18T00:00:00.000Z"))).toEqual({
            AND: [
                { endAt: { gte: new Date("2025-11-18T00:00:00.000Z") } },
                { startAt: { lte: new Date("2026-11-18T00:00:00.000Z") } },
            ],
        });
    });

    it("takes a program starting on the 12th as running from the org zone's 12th", () => {
        // 12:30 AM on the 12th in New York, 11:30 PM on the 11th in Chicago.
        const instant = "2026-10-12T04:30:00Z";
        const startBound = (zone: string) =>
            (recentProgramWhere(calendarDayIn(instant, zone)).AND as { startAt?: { lte: Date } }[])[1].startAt!.lte.toISOString();
        expect(startBound("America/New_York")).toBe("2026-10-12T00:00:00.000Z");
        expect(startBound("America/Chicago")).toBe("2026-10-11T00:00:00.000Z");
    });
});

describe("programAttachedWhere", () => {
    it("attaches an administrator of a program in the recent window, so the check obligation and the new-member trigger reach them", () => {
        const today = new Date("2026-11-18T00:00:00.000Z");
        expect(programAttachedWhere(today).OR).toContainEqual({ programsAdministered: { some: { program: recentProgramWhere(today) } } });
    });
});

describe("positionHeldWhere", () => {
    it("counts a certifier on any tool, and no lower tool level", () => {
        const toolArms = (positionHeldWhere(new Date("2026-11-18T00:00:00.000Z")).OR ?? []).filter((arm) => "toolStatuses" in arm);
        expect(toolArms).toEqual([{ toolStatuses: { some: { level: "MAY_CERTIFY_OTHERS" } } }]);
    });
});

describe("peopleWithoutAccount", () => {
    type Args = { where: { id: { in: number[] }; accounts?: { some?: object } } };
    const LINKED = [2, 9];

    it("names only the asked-about people with no linked sign-in", async () => {
        prisma.person.findMany = jest.fn(async ({ where }: Args) =>
            where.id.in.filter((id) => !where.accounts?.some || LINKED.includes(id)).map((id) => ({ id }))) as unknown as typeof prisma.person.findMany;
        expect(await peopleWithoutAccount([1, 2, 3])).toEqual([1, 3]);
    });
});
