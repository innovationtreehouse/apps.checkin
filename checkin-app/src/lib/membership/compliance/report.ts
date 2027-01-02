import type { DbClient } from "@/lib/db-client";
import { positionHolders, type PositionHolderRow } from "@/lib/membership/positionHolders";
import { upcomingCheckLapses, type UpcomingLapses } from "@/lib/membership/upcomingCheckLapses";
import type { Instant } from "@/lib/time";
import { peopleAwaitingAgreement, peopleFreeTimeWithoutAgreement } from "./agreements";
import { complianceHouseholds, householdReasons, type ComplianceHouseholdRow } from "./households";
import { peopleOwingCheck, peopleWithDisputedCheck, type ComplianceObligatedRow, type CompliancePersonRow } from "./people";
import { loadCompliancePolicy } from "./policy";
import { blanketStampedChecks, mergeInheritedChecks, type ComplianceBlanketStampRow, type ComplianceMergeInheritedRow } from "./unnamedChecks";

export type ComplianceReport = {
    households: ComplianceHouseholdRow[];
    peopleNeedingBgCheck: ComplianceObligatedRow[];
    peopleMissingDob: ComplianceObligatedRow[];
    peopleWithDisputedCheck: CompliancePersonRow[];
    positionHolders: PositionHolderRow[];
    upcomingLapses: UpcomingLapses;
    blanketStamped: ComplianceBlanketStampRow[];
    mergeInheritedBgChecks: ComplianceMergeInheritedRow[];
    peopleAwaitingAgreement: (CompliancePersonRow & { agreementYear: number | null })[];
    peopleFreeTimeWithoutAgreement: (CompliancePersonRow & { lastVisitAt: string })[];
};

/**
 * The Board's pull-only membership compliance report on `today`, the org's calendar day.
 * Nothing here revokes or opens anything: a human follows up. Households carry every
 * reason that applies to them; people are listed separately, since program people may
 * sit outside a member household. The check lists and position holders are empty when
 * the check policy is unset; `upcomingLapses` says so instead. `bgClearedSince` narrows
 * the blanket-stamp list, a one-time cleanup, to clearances at or after that moment.
 */
export async function complianceReport(db: DbClient, input: { today: Date; bgClearedSince: Instant | null }): Promise<ComplianceReport> {
    const policy = await loadCompliancePolicy(db, input.today);
    const reasons = await householdReasons(db, policy);
    const { needingCheck, missingDob } = await peopleOwingCheck(db, policy);
    const disputed = await peopleWithDisputedCheck(db);
    const holders = policy.checkPolicySet ? await positionHolders(db, policy.boundary, policy.bgRecheckMonths, input.today) : [];
    const blanketStamped = await blanketStampedChecks(db, input.bgClearedSince);
    const mergeInheritedBgChecks = await mergeInheritedChecks(db);
    const awaiting = await peopleAwaitingAgreement(db);
    const freeTime = await peopleFreeTimeWithoutAgreement(db, policy);
    const upcomingLapses = await upcomingCheckLapses(
        db,
        policy.bgRecheckMonths === null ? null : { orgMembershipYearBoundary: policy.boundary, bgRecheckMonths: policy.bgRecheckMonths },
        input.today,
    );
    return {
        households: reasons.size === 0 ? [] : await complianceHouseholds(db, reasons),
        peopleNeedingBgCheck: needingCheck,
        peopleMissingDob: missingDob,
        peopleWithDisputedCheck: disputed,
        positionHolders: holders,
        upcomingLapses,
        blanketStamped,
        mergeInheritedBgChecks,
        peopleAwaitingAgreement: awaiting,
        peopleFreeTimeWithoutAgreement: freeTime,
    };
}

/** The report with nothing said of a disputed check in `householdId`; its other reasons stay. */
export function withoutDisputesOf(report: ComplianceReport, householdId: number | null): ComplianceReport {
    if (householdId === null) return report;
    return {
        ...report,
        households: report.households
            .map((h) => (h.id === householdId ? { ...h, reasons: h.reasons.filter((r) => r !== "BG_DISPUTED") } : h))
            .filter((h) => h.reasons.length > 0),
        peopleWithDisputedCheck: report.peopleWithDisputedCheck.filter((p) => p.householdId !== householdId),
    };
}
