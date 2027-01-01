import type { DbClient } from "@/lib/db-client";
import { leadMembersWhere } from "@/lib/household/leads";
import { checkStandingsByHousehold, householdQualifies, type HouseholdCheckStandings } from "@/lib/membership/checkRejections";
import { bgThresholdForYear } from "@/lib/membership/renewal";
import type { CompliancePolicy } from "./policy";

/**
 * Why a household is on the report:
 *   STALE_BG — ACTIVE, and no lead has a check date that is still valid.
 *   BG_AWAITING_REVIEWER — ACTIVE, and a check requested for it is open and names nobody yet.
 *   BG_DISPUTED — ACTIVE, and someone in it has a disputed check.
 *   STUCK_BG_CLEARANCE — a process parked at PENDING_BG_CLEARANCE: paid, never cleared.
 */
export type HouseholdReason = "STALE_BG" | "BG_AWAITING_REVIEWER" | "BG_DISPUTED" | "STUCK_BG_CLEARANCE";

/** Why a household fails householdQualifies; one that fails always has at least one reason. */
export function checkFailureReasons({ members, awaitingNaming }: HouseholdCheckStandings): HouseholdReason[] {
    const reasons: HouseholdReason[] = [];
    if (!members.some((m) => m.isHouseholdLead && m.dateValid)) reasons.push("STALE_BG");
    if (awaitingNaming) reasons.push("BG_AWAITING_REVIEWER");
    if (members.some((m) => m.standing === "DISPUTED")) reasons.push("BG_DISPUTED");
    return reasons;
}

/**
 * ACTIVE households whose checks fail at the start of the year their application paid
 * for, or the live year when no paid application names one, each with its reasons.
 * Empty when the policy is unset.
 */
export async function failingCheckHouseholds(db: DbClient, policy: CompliancePolicy): Promise<Map<number, HouseholdReason[]>> {
    if (!policy.checkPolicySet) return new Map();
    const active = await db.orgMembership.findMany({
        where: { status: "ACTIVE" },
        select: {
            householdId: true,
            processes: {
                where: { kind: { in: ["INITIAL", "RENEWAL"] }, status: "ACTIVE" },
                orderBy: { id: "desc" },
                take: 1,
                select: { appliesToYear: true },
            },
        },
    });
    const thresholds = new Map(
        active.map((m) => [m.householdId, bgThresholdForYear(policy.boundary, policy.bgRecheckMonths, m.processes[0]?.appliesToYear ?? policy.liveYear)]),
    );
    const standings = await checkStandingsByHousehold(db, thresholds);
    return new Map([...standings].filter(([, standing]) => !householdQualifies(standing)).map(([householdId, standing]) => [householdId, checkFailureReasons(standing)]));
}

export async function stuckAtClearanceHouseholds(db: DbClient): Promise<number[]> {
    const stuck = await db.orgMembershipProcess.findMany({
        where: { status: "PENDING_BG_CLEARANCE" },
        select: { orgMembership: { select: { householdId: true } } },
    });
    return stuck.flatMap((p) => (p.orgMembership ? [p.orgMembership.householdId] : []));
}

/** Every household with a reason, each with all its reasons. */
export async function householdReasons(db: DbClient, policy: CompliancePolicy): Promise<Map<number, Set<HouseholdReason>>> {
    const reasons = new Map<number, Set<HouseholdReason>>();
    const add = (householdId: number, reason: HouseholdReason) => {
        const set = reasons.get(householdId) ?? new Set<HouseholdReason>();
        set.add(reason);
        reasons.set(householdId, set);
    };
    for (const [id, failures] of await failingCheckHouseholds(db, policy)) failures.forEach((reason) => add(id, reason));
    for (const id of await stuckAtClearanceHouseholds(db)) add(id, "STUCK_BG_CLEARANCE");
    return reasons;
}

/** The most recent lead check: the date the board chases on a STALE_BG row. */
export function latestLeadCheck(leads: { lastBackgroundCheck: Date | null }[]): Date | null {
    const checks = leads.map((l) => l.lastBackgroundCheck).filter((d): d is Date => d !== null);
    return checks.length ? checks.reduce((a, b) => (a > b ? a : b)) : null;
}

export async function complianceHouseholds(db: DbClient, reasons: Map<number, Set<HouseholdReason>>) {
    const households = await db.household.findMany({
        where: { id: { in: [...reasons.keys()] } },
        select: {
            id: true,
            name: true,
            householdMembers: {
                where: leadMembersWhere(),
                select: { id: true, name: true, phone: true, email: true, lastBackgroundCheck: true },
            },
        },
        orderBy: { name: "asc" },
    });
    return households.map((h) => ({
        id: h.id,
        name: h.name || `Household #${h.id}`,
        reasons: [...(reasons.get(h.id) ?? [])],
        lastBackgroundCheck: latestLeadCheck(h.householdMembers)?.toISOString() ?? null,
        leads: h.householdMembers.map((p) => ({
            id: p.id,
            name: p.name,
            phone: p.phone,
            email: p.email,
        })),
    }));
}

export type ComplianceHouseholdRow = Awaited<ReturnType<typeof complianceHouseholds>>[number];
