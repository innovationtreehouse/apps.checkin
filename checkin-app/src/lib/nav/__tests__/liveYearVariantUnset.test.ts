import prisma from "@/lib/prisma";
import { liveYearVariantUnset } from "@/lib/nav/todoCounts";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { membershipYearVariant: { findUnique: jest.fn() } } }));

const findUnique = prisma.membershipYearVariant.findUnique as jest.Mock;
const boundary = new Date("2000-09-01T00:00:00.000Z");
const offSeason = new Date("2026-11-01T00:00:00.000Z");
const dayBeforeWindow = new Date("2027-06-30T00:00:00.000Z");
const inWindow = new Date("2027-07-15T00:00:00.000Z");

describe("liveYearVariantUnset", () => {
    beforeEach(() => findUnique.mockReset());

    it("off season, asks only about the year in progress, not the coming year", async () => {
        findUnique.mockResolvedValue(null);
        await expect(liveYearVariantUnset(boundary, offSeason)).resolves.toBe(1);
        expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { membershipYear: 2026 } }));
    });

    it("the day before the renewal window, still asks about the year in progress", async () => {
        findUnique.mockResolvedValue({ membershipYear: 2026 });
        await expect(liveYearVariantUnset(boundary, dayBeforeWindow)).resolves.toBe(0);
        expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { membershipYear: 2026 } }));
    });

    it("inside the window, asks about the coming year, which is now live", async () => {
        findUnique.mockResolvedValue(null);
        await expect(liveYearVariantUnset(boundary, inWindow)).resolves.toBe(1);
        expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { membershipYear: 2027 } }));
    });

    it("counts nothing when the live year has a row", async () => {
        findUnique.mockResolvedValue({ membershipYear: 2026 });
        await expect(liveYearVariantUnset(boundary, offSeason)).resolves.toBe(0);
    });

    it("does not count anything with no boundary, which is its own term", async () => {
        await expect(liveYearVariantUnset(null, offSeason)).resolves.toBe(0);
        expect(findUnique).not.toHaveBeenCalled();
    });
});
