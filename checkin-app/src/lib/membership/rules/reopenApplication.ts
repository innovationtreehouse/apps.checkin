import type { HouseholdStatus } from "@/lib/membership/householdStatus";
import type { ProcessKind } from "@/lib/membership/lifecycle";
import { membershipYearEnded, membershipYearLabel, reopenYearRefusal } from "@/lib/programYear";

/** What decides whether a closed application may reopen. `today` is an org calendar day. */
type ClosedApplication = {
    kind: ProcessKind;
    membershipYear: number | null;
    boundary: Date | null | undefined;
    today: Date;
    /** Null when the application has no household, or its household has no membership. */
    membershipStatus: HouseholdStatus | null;
    /** The open application that reopening this one would double, if any. */
    siblingId: number | null;
};

/**
 * Why reopening would break a household rule, or null. A DENIED household starts
 * nothing; a household has one open application at a time (BLOCKED counts as open:
 * the board must resolve it first); an ACTIVE household gets renewals, never a
 * second joining application; a household application is reopened only within its
 * own membership year. Person-scoped kinds allow one open item per subject.
 */
export function reopenBar({ kind, membershipYear, boundary, today, membershipStatus, siblingId }: ClosedApplication): string | null {
    const yearRefusal = kind === "PERSON_AGREEMENT"
        ? agreementYearRefusal(membershipYear, boundary, today)
        : reopenYearRefusal(kind, membershipYear, boundary, today);
    if (yearRefusal) return yearRefusal;
    if (membershipStatus === "DENIED") return "This household has been denied membership. Restore the household before reopening its application.";
    if (kind === "INITIAL" && membershipStatus === "ACTIVE") return "This household is already an active Treehouse Member, so its joining application cannot be reopened.";
    if (siblingId !== null) return `Another application (#${siblingId}) is already open for this household. Resolve or close it first.`;
    return null;
}

/** Why an agreement for `year` can't be reopened, or null: its year has ended. */
function agreementYearRefusal(year: number | null, boundary: Date | null | undefined, today: Date): string | null {
    if (year == null || !boundary || !membershipYearEnded(year, boundary, today)) return null;
    return `This agreement is for ${membershipYearLabel(year)}, which has ended, so it can't be reopened.`;
}
