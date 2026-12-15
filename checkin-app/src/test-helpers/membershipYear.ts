import { membershipYearCycle } from '@/lib/programYear';

/** The live membership year on `today` under `boundary`: the year the app sells a new application for. */
export function testMembershipYear(boundary: Date, today: Date = new Date()): number {
    return membershipYearCycle(boundary, today).cycleStart.getUTCFullYear();
}

/**
 * The live membership year now under the 1 September boundary setMembershipYearBoundary
 * sets: the year a fixture's joining application, renewal or agreement is for. A suite
 * that sets another boundary takes its year from testMembershipYear instead.
 */
export const TEST_MEMBERSHIP_YEAR = testMembershipYear(new Date('2000-09-01T00:00:00Z'));
