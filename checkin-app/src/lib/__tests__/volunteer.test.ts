import { canSeeCatalog, canSubmitReceipts, isTreehouseVolunteer } from '@/lib/volunteer';
import { ROLE_FLAGS } from '@/lib/roles';
import { resolveAccess } from '@/security/access-resolvers';
import type { AuthResult } from '@/types/auth';
import { ORG_DOMAIN } from '@/lib/config';
import { ageBand } from '@/lib/programAge';
import { APP_TIMEZONE, calendarDayIn } from '@/lib/time';

const today = calendarDayIn(new Date(), APP_TIMEZONE);

const activeAdult = { isActiveOrgMember: true, ageBand: 'adult' as const };

describe('isTreehouseVolunteer', () => {
    it('denies a missing user and a plain signed-in member', () => {
        expect(isTreehouseVolunteer(undefined)).toBe(false);
        expect(isTreehouseVolunteer({ ...activeAdult, programsLed: [] })).toBe(false);
    });

    it.each(ROLE_FLAGS)('admits the %s role without a membership', (flag) => {
        expect(isTreehouseVolunteer({ [flag]: true })).toBe(true);
    });

    it('admits a verified staff account without a membership', () => {
        expect(isTreehouseVolunteer({ hd: ORG_DOMAIN, emailVerified: true, email: `ops@${ORG_DOMAIN}` })).toBe(true);
    });

    it('does not take staff status from an email or an unverified claim', () => {
        expect(isTreehouseVolunteer({ email: `ops@${ORG_DOMAIN}` })).toBe(false);
        expect(isTreehouseVolunteer({ hd: ORG_DOMAIN, emailVerified: false, email: `ops@${ORG_DOMAIN}` })).toBe(false);
        // A dev persona minted with the org gate claims is still the persona, not staff.
        expect(isTreehouseVolunteer({ hd: ORG_DOMAIN, emailVerified: true, email: 'parent@example.com' })).toBe(false);
    });

    it.each([
        ['program leader', { programsLed: [3] }],
        ['program volunteer', { isProgramVolunteer: true }],
        ['volunteer family member', { isVolunteerFamily: true }],
    ])('admits a %s only as a known adult with an active membership', (_label, leg) => {
        expect(isTreehouseVolunteer({ ...leg, ...activeAdult })).toBe(true);
        expect(isTreehouseVolunteer({ ...leg, ...activeAdult, isActiveOrgMember: false })).toBe(false);
        expect(isTreehouseVolunteer({ ...leg, ...activeAdult, ageBand: 'youth' })).toBe(false);
        expect(isTreehouseVolunteer({ ...leg, ...activeAdult, ageBand: 'unknown' })).toBe(false);
    });

    it('ignores a volunteer-designation email', () => {
        expect(isTreehouseVolunteer({ ...activeAdult, email: 'volunteer@gmail.com' })).toBe(false);
    });
});

describe('canSeeCatalog', () => {
    it('admits every Treehouse Volunteer', () => {
        expect(canSeeCatalog({ isFinance: true })).toBe(true);
        expect(canSeeCatalog({ ...activeAdult, isProgramVolunteer: true })).toBe(true);
    });

    it('admits the youth of an active Volunteer Family, not of a lapsed one', () => {
        expect(canSeeCatalog({ ageBand: 'youth', isVolunteerFamily: true, isActiveOrgMember: true })).toBe(true);
        expect(canSeeCatalog({ ageBand: 'youth', isVolunteerFamily: true, isActiveOrgMember: false })).toBe(false);
    });

    it('admits a youth program volunteer, and not a plain youth member', () => {
        expect(canSeeCatalog({ ageBand: 'youth', isProgramVolunteer: true, isActiveOrgMember: true })).toBe(true);
        expect(canSeeCatalog({ ageBand: 'youth', isActiveOrgMember: true })).toBe(false);
    });

    it('denies a missing user', () => {
        expect(canSeeCatalog(undefined)).toBe(false);
    });
});

describe('canSubmitReceipts', () => {
    it('admits an adult whose household membership is ACTIVE, with no volunteer status', () => {
        expect(canSubmitReceipts(activeAdult)).toBe(true);
    });

    it('refuses an adult without an ACTIVE membership', () => {
        expect(canSubmitReceipts({ ageBand: 'adult' })).toBe(false);
        expect(canSubmitReceipts({ ...activeAdult, isActiveOrgMember: false })).toBe(false);
    });

    it('admits a Treehouse Volunteer by role, without a membership', () => {
        expect(canSubmitReceipts({ isFinance: true })).toBe(true);
    });

    it('refuses a youth or unknown age in an ACTIVE membership, and no session', () => {
        expect(canSubmitReceipts({ isActiveOrgMember: true, ageBand: 'youth' })).toBe(false);
        expect(canSubmitReceipts({ isActiveOrgMember: true, ageBand: 'unknown' })).toBe(false);
        expect(canSubmitReceipts(undefined)).toBe(false);
    });

    it('refuses an ACTIVE member with no date of birth and no over-25 declaration', () => {
        expect(canSubmitReceipts({ isActiveOrgMember: true, ageBand: ageBand({ dateOfBirth: null, ageToCome: null }, today) })).toBe(false);
    });

    it('admits an ACTIVE member who declared they are over 25', () => {
        expect(canSubmitReceipts({ isActiveOrgMember: true, ageBand: ageBand({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null }, today) })).toBe(true);
    });

    it('admits a verified staff account of unknown age without a membership', () => {
        expect(canSubmitReceipts({ ageBand: 'unknown', hd: ORG_DOMAIN, emailVerified: true, email: `ops@${ORG_DOMAIN}` })).toBe(true);
    });

    it('admits a Board member who is a youth by date of birth', () => {
        const youth = ageBand({ dateOfBirth: new Date(Date.now() - 10 * 365 * 86_400_000), ageToCome: null }, today);
        expect(youth).toBe('youth');
        expect(canSubmitReceipts({ ageBand: youth, isBoardMember: true })).toBe(true);
    });

    it.each([
        ['an active adult', activeAdult],
        ['a lapsed adult', { ...activeAdult, isActiveOrgMember: false }],
        ['an active youth', { isActiveOrgMember: true, ageBand: 'youth' as const }],
        ['a lapsed program volunteer', { ...activeAdult, isActiveOrgMember: false, isProgramVolunteer: true }],
        ['a lapsed finance holder', { ageBand: 'adult' as const, isFinance: true }],
        ['a staff account', { ageBand: 'unknown' as const, hd: ORG_DOMAIN, emailVerified: true, email: `ops@${ORG_DOMAIN}` }],
    ])("answers as the 'receipt-submitter' gate does for %s", async (_who, claims) => {
        const auth = { type: 'session', user: { id: 7, ...claims } } as AuthResult;
        const callerContext = { selfId: 7 } as Parameters<typeof resolveAccess>[1]['callerContext'];
        expect(canSubmitReceipts(claims)).toBe((await resolveAccess('receipt-submitter', { auth, params: {}, callerContext })).allowed);
    });
});
