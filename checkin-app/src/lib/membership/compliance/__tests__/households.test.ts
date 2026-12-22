import type { DbClient } from "@/lib/db-client";
import { staleCheckHouseholds } from "@/lib/membership/compliance/households";

const policy = {
    today: new Date("2026-11-30T00:00:00Z"),
    checkPolicySet: true,
    boundary: new Date("2000-09-01T00:00:00Z"),
    bgRecheckMonths: 12,
    liveYear: 2026,
};

/** Valid at the start of membership year 2025, expired by the start of 2026. */
const CHECK = new Date("2025-01-01T00:00:00Z");

const lead = (id: number, householdId: number) => ({ id, householdId, isHouseholdLead: true, lastBackgroundCheck: CHECK });

it("judges each household by its own year, dispute and unnamed review, reading people and reviews once", async () => {
    const membership = (householdId: number, appliesToYear?: number) => ({ householdId, processes: appliesToYear ? [{ appliesToYear }] : [] });
    const people = jest.fn().mockResolvedValue([lead(1, 10), lead(2, 20), lead(3, 30), lead(4, 40)]);
    const processes = jest.fn()
        .mockResolvedValueOnce([{ id: 7, status: "BLOCKED", bgConsentAt: CHECK, subjectPersonId: 3 }])
        .mockResolvedValueOnce([{ requestedForHouseholdId: 40 }]);
    const db = {
        orgMembership: { findMany: jest.fn().mockResolvedValue([membership(10, 2025), membership(20), membership(30, 2025), membership(40, 2025), membership(50, 2025)]) },
        person: { findMany: people },
        orgMembershipProcess: { findMany: processes },
        auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as DbClient;

    // 10 qualifies; 20 is measured against the live year; 30 is disputed; 40 waits for a name; 50 has no lead.
    expect(await staleCheckHouseholds(db, policy)).toEqual([20, 30, 40, 50]);
    expect(people).toHaveBeenCalledTimes(1);
    expect(processes).toHaveBeenCalledTimes(2);
});
