const visitFindMany = jest.fn();
const personFindMany = jest.fn();
const toolFindMany = jest.fn();
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        visit: { findMany: (...a: unknown[]) => visitFindMany(...a) },
        person: { findMany: (...a: unknown[]) => personFindMany(...a) },
        tool: { findMany: (...a: unknown[]) => toolFindMany(...a) },
    },
}));

import { getKioskCertifications } from "@/lib/getKioskCertifications";

const people = [
    {
        id: 1,
        email: "alex@example.com",
        name: "Alex Smith",
        nickname: "Al",
        toolStatuses: [{ toolId: 9, level: "CERTIFIED" }],
    },
];
const tools = [{ id: 9, name: "Laser" }];

beforeEach(() => {
    visitFindMany.mockReset();
    personFindMany.mockReset();
    toolFindMany.mockReset();
    visitFindMany.mockResolvedValue([{ person: people[0] }]);
    personFindMany.mockResolvedValue(people);
    toolFindMany.mockResolvedValue(tools);
});

describe("getKioskCertifications", () => {
    it("ships the kiosk label — no last name, no email", async () => {
        const first = await getKioskCertifications({ limitToPresent: true });

        expect(first.participants).toEqual([
            { id: 1, name: "Al", toolStatuses: [{ toolId: 9, level: "CERTIFIED" }] },
        ]);
        expect(JSON.stringify(first)).not.toMatch(/Smith|@example\.com/);
        expect(personFindMany).not.toHaveBeenCalled();
    });

    it.each([true, false])("reads the grid fresh on every call (limitToPresent: %p)", async (limitToPresent) => {
        expect((await getKioskCertifications({ limitToPresent })).tools).toEqual(tools);
        const renamed = [{ id: 9, name: "Laser Cutter" }];
        toolFindMany.mockResolvedValue(renamed);
        expect((await getKioskCertifications({ limitToPresent })).tools).toEqual(renamed);
    });
});
