const visitFindMany = jest.fn();
const personFindMany = jest.fn();
const toolFindMany = jest.fn();
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {
    visit: { findMany: (...a: unknown[]) => visitFindMany(...a) },
    person: { findMany: (...a: unknown[]) => personFindMany(...a) },
    tool: { findMany: (...a: unknown[]) => toolFindMany(...a) },
} }));

type Attendance = typeof import("@/lib/getFullAttendance");
type Certifications = typeof import("@/lib/getKioskCertifications");

/** A fresh copy of a module and everything it imports, as a separate route chunk has. */
function copyOf<T extends object>(path: string): T {
    let copy!: T;
    jest.isolateModules(() => { copy = jest.requireActual<T>(path); });
    return copy;
}
const signal = () => copyOf<typeof import("@/lib/rosterChanged")>("@/lib/rosterChanged").rosterChanged();

beforeEach(() => {
    for (const query of [visitFindMany, personFindMany, toolFindMany]) query.mockReset().mockResolvedValue([]);
});

/** Reads twice, signals, reads again: the first pair is one query and the signal forces another. */
async function expectCleared(read: () => Promise<unknown>, query: jest.Mock) {
    query.mockClear();
    await read();
    await read();
    expect(query).toHaveBeenCalledTimes(1);
    signal();
    await read();
    expect(query).toHaveBeenCalledTimes(2);
}

it.each([true, false])("clears the attendance roster in every loaded copy (kiosk: %p)", async (kiosk) => {
    for (const copy of [copyOf<Attendance>("@/lib/getFullAttendance"), copyOf<Attendance>("@/lib/getFullAttendance")]) {
        await expectCleared(() => copy.getFullAttendance({ kiosk }), visitFindMany);
    }
});

it.each([true, false])("clears the certifications grid when only that module is loaded (limitToPresent: %p)", async (limitToPresent) => {
    const copy = copyOf<Certifications>("@/lib/getKioskCertifications");
    await expectCleared(() => copy.getKioskCertifications({ limitToPresent }), toolFindMany);
});
