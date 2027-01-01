import type { DbClient } from "@/lib/db-client";
import { checkStanding, disputingReviews, householdQualifies, type CheckReviewFacts, type HouseholdCheckStandings } from "@/lib/membership/checkStanding";
import { checkFailureReasons, failingCheckHouseholds } from "@/lib/membership/compliance/households";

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
    expect([...(await failingCheckHouseholds(db, policy))]).toEqual([
        [20, ["STALE_BG"]],
        [30, ["BG_DISPUTED"]],
        [40, ["BG_AWAITING_REVIEWER"]],
        [50, ["STALE_BG"]],
    ]);
    expect(people).toHaveBeenCalledTimes(1);
    expect(processes).toHaveBeenCalledTimes(2);
});

describe("checkFailureReasons", () => {
    const THRESHOLD = new Date("2025-09-01T00:00:00Z");
    const VALID = new Date("2026-01-01T00:00:00Z");
    const REJECTED: CheckReviewFacts = { id: 1, status: "BLOCKED", bgConsentAt: true, sentBack: false };
    const OPEN: CheckReviewFacts = { id: 2, status: "PENDING_BG_REVIEW", bgConsentAt: true, sentBack: false };

    type Member = HouseholdCheckStandings["members"][number];
    const member = (isHouseholdLead: boolean, checked: Date | null, reviews: CheckReviewFacts[] = []): Member => ({
        personId: 1,
        isHouseholdLead,
        standing: checkStanding(checked, reviews, THRESHOLD),
        dateValid: checked === VALID,
        disputing: disputingReviews(reviews),
    });
    const validLead = member(true, VALID);

    it.each<[string, Member[], boolean, string[]]>([
        ["no lead with a valid date", [member(true, CHECK), member(false, VALID)], false, ["STALE_BG"]],
        ["a valid lead and an unnamed check", [validLead], true, ["BG_AWAITING_REVIEWER"]],
        ["a valid lead and another member's rejected check", [validLead, member(false, null, [REJECTED])], false, ["BG_DISPUTED"]],
        ["a lead whose valid check is itself disputed", [member(true, VALID, [REJECTED])], false, ["BG_DISPUTED"]],
        ["a disputed check and an unnamed one", [validLead, member(false, null, [REJECTED])], true, ["BG_AWAITING_REVIEWER", "BG_DISPUTED"]],
        ["an expired lead whose check is disputed", [member(true, CHECK, [REJECTED])], false, ["STALE_BG", "BG_DISPUTED"]],
    ])("%s", (_name, members, awaitingNaming, expected) => {
        expect(checkFailureReasons({ members, awaitingNaming })).toEqual(expected);
    });

    it("gives a reason to every household that does not qualify, and to one that does only for a dispute", () => {
        const people = [true, false].flatMap((isLead) =>
            [VALID, CHECK, null].flatMap((checked) => [[], [REJECTED], [OPEN]].map((reviews) => member(isLead, checked, reviews))));
        const households = [[], ...people.map((p) => [p]), ...people.flatMap((a) => people.map((b) => [a, b]))];
        for (const members of households) {
            for (const awaitingNaming of [true, false]) {
                const household = { members, awaitingNaming };
                const reasons = checkFailureReasons(household);
                if (householdQualifies(household)) expect(reasons).toEqual(members.some((m) => m.standing === "DISPUTED") ? ["BG_DISPUTED"] : []);
                else expect(reasons).not.toEqual([]);
            }
        }
    });
});
