import { membershipYearCycle } from '@/lib/programYear';

/**
 * The live membership year now under the 1 September boundary setMembershipYearBoundary
 * sets: the year a fixture's joining application, renewal or agreement is for.
 */
export const TEST_MEMBERSHIP_YEAR = membershipYearCycle(new Date('2000-09-01T00:00:00Z'), new Date()).cycleStart.getUTCFullYear();
