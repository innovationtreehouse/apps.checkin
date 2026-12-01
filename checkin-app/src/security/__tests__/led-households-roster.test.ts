/**
 * @jest-environment node
 */
/**
 * led_households roster resolves from the DB, not the JWT claim, and counts
 * actual household leads only.
 *
 * The roster (buildCallerContext → ctx.ledHouseholdMemberIds) reads the
 * person's lead flag from the database, so a lead promoted after their token
 * was minted gets it at once. A sysadmin who is not a lead gets nothing: a
 * sysadmin has no lead rights in their own household.
 *
 * These pin the roster prefetch (the transitive path that feeds led_households)
 * against buildCallerContext directly, since the hand-built CallerContext in
 * visit-household-lead-scope.test.ts cannot see this gate.
 */
import prisma from '@/lib/prisma';
import { buildCallerContext } from '../access-resolvers';
import { stripValue } from '../stripper';
import type { CtxNeeds, Token } from '../core';
import type { AuthResult } from '@/types/auth';

// A route whose only row-scoped grant is led_households: the roster prefetch
// and nothing else (what deriveCtxNeeds yields for /api/attendance/manual/[id]).
const LED_ONLY: CtxNeeds = {
    programs: false,
    programHouseholds: false,
    programEvents: false,
    activeVisitors: false,
    ledHouseholdMembers: true,
    householdMembers: false,
    enrolledPrograms: false,
    administeredPrograms: false,
    administeredHouseholds: false,
};

// The view the registry grants both /api/attendance/manual/[id] verbs.
const VIEW: Token[] = ['their_own:personal', 'led_households:personal', 'public'];
// The led-scoped part of the GET /api/household view, which carries a peer's
// background-check status.
const HOUSEHOLD_VIEW: Token[] = ['their_own:internal', 'led_households:internal', 'public'];

// Household 2 = people 5, 6, 9. The row under test belongs to 9, so the caller
// (5) is never the owner — their_own can't mask what led_households grants.
const memberVisit = { id: 1, personId: 9, arrivedAt: new Date(0), departedAt: new Date(1), deletedAt: null };
const memberBgStatus = { personId: 9, status: 'valid' };
const HOUSEHOLD_2 = [{ id: 5 }, { id: 6 }, { id: 9 }];

function sessionAuth(id: number, householdLeadClaim: boolean, isSysadmin = false): AuthResult {
    return {
        type: 'session',
        user: {
            id,
            householdId: 2,
            isSysadmin,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            householdLead: householdLeadClaim,
        },
    };
}

/** Stub householdLeadship's findUnique + the roster findMany. */
function mockDb(row: { isHouseholdLead: boolean; isSysadmin: boolean } | null) {
    const findUnique = jest.fn().mockResolvedValue(row && { householdId: 2, ...row });
    const findMany = jest.fn().mockResolvedValue(HOUSEHOLD_2);
    prisma.person.findUnique = findUnique;
    prisma.person.findMany = findMany;
    return { findUnique, findMany };
}

describe('ledHouseholdMemberIds prefetch reads the lead flag from the DB', () => {
    it('populates the roster for an actual household lead', async () => {
        const { findUnique, findMany } = mockDb({ isHouseholdLead: true, isSysadmin: false });

        const ctx = await buildCallerContext(sessionAuth(5, true), LED_ONLY);

        expect(findUnique).toHaveBeenCalledWith({
            where: { id: 5 },
            select: { householdId: true, isHouseholdLead: true, isSysadmin: true },
        });
        expect(findMany).toHaveBeenCalledWith({
            where: { householdId: 2 },
            select: { id: true },
        });
        expect([...ctx.ledHouseholdMemberIds].sort()).toEqual([5, 6, 9]);

        const visit = stripValue('Visit', memberVisit, VIEW, ctx) as Record<string, unknown>;
        expect(visit.arrivedAt).toEqual(memberVisit.arrivedAt);
        expect(visit.departedAt).toEqual(memberVisit.departedAt);

        const bg = stripValue('HouseholdPeerBgStatus', memberBgStatus, HOUSEHOLD_VIEW, ctx) as Record<string, unknown>;
        expect(bg.status).toBe('valid');
    });

    it('leaves the roster empty for a sysadmin who is not a household lead', async () => {
        const { findMany } = mockDb({ isHouseholdLead: false, isSysadmin: true });

        const ctx = await buildCallerContext(sessionAuth(5, false, true), LED_ONLY);

        expect(findMany).not.toHaveBeenCalled();
        expect(ctx.ledHouseholdMemberIds.size).toBe(0);

        const visit = stripValue('Visit', memberVisit, VIEW, ctx) as Record<string, unknown>;
        expect(visit).not.toHaveProperty('arrivedAt');
        expect(visit).not.toHaveProperty('departedAt');
        expect(visit.personId).toBe(9);

        const bg = stripValue('HouseholdPeerBgStatus', memberBgStatus, HOUSEHOLD_VIEW, ctx) as Record<string, unknown>;
        expect(bg).not.toHaveProperty('status');
        expect(bg.personId).toBe(9);
    });

    it('leaves the roster empty for a genuine non-lead household member', async () => {
        // The invariant led_households exists to enforce: sharing a household is
        // not leading it, so the findMany never runs.
        const { findMany } = mockDb({ isHouseholdLead: false, isSysadmin: false });

        const ctx = await buildCallerContext(sessionAuth(6, false), LED_ONLY);

        expect(findMany).not.toHaveBeenCalled();
        expect(ctx.ledHouseholdMemberIds.size).toBe(0);

        const out = stripValue('Visit', memberVisit, VIEW, ctx) as Record<string, unknown>;
        expect(out).not.toHaveProperty('arrivedAt');
        expect(out).not.toHaveProperty('departedAt');
        expect(out.personId).toBe(9); // public tier still rides through
    });

    it('populates the roster for a stale-JWT lead (claim false, DB true)', async () => {
        // Promoted to lead after the token was minted. The claim says not-lead;
        // the DB says lead, and the DB decides.
        mockDb({ isHouseholdLead: true, isSysadmin: false });

        const ctx = await buildCallerContext(sessionAuth(5, false), LED_ONLY);

        expect([...ctx.ledHouseholdMemberIds].sort()).toEqual([5, 6, 9]);
        const out = stripValue('Visit', memberVisit, VIEW, ctx) as Record<string, unknown>;
        expect(out.arrivedAt).toEqual(memberVisit.arrivedAt);
    });

    it('leaves the roster empty when the caller has no household', async () => {
        const { findMany } = mockDb(null); // householdLeadship returns null

        const ctx = await buildCallerContext(sessionAuth(77, false), LED_ONLY);

        expect(findMany).not.toHaveBeenCalled();
        expect(ctx.ledHouseholdMemberIds.size).toBe(0);
    });
});
