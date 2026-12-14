/**
 * Unit tests for the admission gate (resolveAccess). Pure: no DB, no HTTP.
 * Focus on the 'self' case binding to the resource id param — a latent IDOR
 * guard, so it must fail closed on a present-but-mismatched id.
 */
import { callerHoldsRole, resolveAccess, type ResolverContext } from '@/security/access-resolvers';
import type { Authorize } from '@/security/core';
import type { AuthResult } from '@/types/auth';
import prisma from '@/lib/prisma';

const session = (id: number): AuthResult => ({
    type: 'session',
    user: {
        id,
        email: 'u@x.test',
        isSysadmin: false,
        isBoardMember: false,
        isKeyholder: false,
        isBackgroundCheckReviewer: false,
        isOperations: false,
        isInventoryManager: false,
    },
});

const rctx = (
    auth: AuthResult,
    params: Record<string, string> = {},
    callerOverrides: Partial<ResolverContext['callerContext']> = {},
): ResolverContext => ({
    auth,
    params,
    callerContext: {
        selfId: auth.type === 'session' ? auth.user.id : undefined,
        householdId: undefined,
        isKeyholder: false,
        isKiosk: false,
        programsLed: new Set(),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
        ...callerOverrides,
    },
});

describe("resolveAccess 'self'", () => {
    test('no id param + session → allowed (handler scopes itself, e.g. GET /api/profile)', async () => {
        expect((await resolveAccess('self', rctx(session(42)))).allowed).toBe(true);
    });

    test('matching id param → allowed', async () => {
        expect((await resolveAccess('self', rctx(session(42), { id: '42' }))).allowed).toBe(true);
    });

    test('mismatched id param → denied (IDOR fail-closed)', async () => {
        expect((await resolveAccess('self', rctx(session(42), { id: '43' }))).allowed).toBe(false);
    });

    test('non-numeric id param → denied', async () => {
        expect((await resolveAccess('self', rctx(session(42), { id: 'abc' }))).allowed).toBe(false);
    });

    test('no session → denied', async () => {
        expect((await resolveAccess('self', rctx({ type: 'unauthenticated' }, { id: '42' }))).allowed).toBe(false);
    });
});

// The branches below are real authorize values (access-resolvers.ts switch) but no
// route in the current registry uses them, so registryAuthz marks them 'unhandled'
// and never drives them through resolveAccess. Cover each one allowed + denied here.

describe("resolveAccess 'program-lead-mentor'", () => {
    test('caller leads the program in the id param → allowed', async () => {
        expect(
            (await resolveAccess('program-lead-mentor', rctx(session(1), { id: '5' }, { programsLed: new Set([5]) }))).allowed,
        ).toBe(true);
    });

    test('admin who does not lead it → allowed (admin bypass)', async () => {
        const admin = session(1);
        if (admin.type === 'session') admin.user.isSysadmin = true;
        expect((await resolveAccess('program-lead-mentor', rctx(admin, { id: '5' }))).allowed).toBe(true);
    });

    test('caller does not lead the program and is not admin → denied', async () => {
        expect((await resolveAccess('program-lead-mentor', rctx(session(1), { id: '5' }))).allowed).toBe(false);
    });

    test('non-numeric id → denied', async () => {
        expect(
            (await resolveAccess('program-lead-mentor', rctx(session(1), { id: 'abc' }, { programsLed: new Set([5]) }))).allowed,
        ).toBe(false);
    });
});

describe("resolveAccess 'program-core-volunteer'", () => {
    test('caller is a core volunteer of the program in the id param → allowed', async () => {
        expect(
            (await resolveAccess('program-core-volunteer', rctx(session(1), { id: '5' }, { programsCoreVolIn: new Set([5]) }))).allowed,
        ).toBe(true);
    });

    test('caller is not a core volunteer and not admin → denied', async () => {
        expect((await resolveAccess('program-core-volunteer', rctx(session(1), { id: '5' }))).allowed).toBe(false);
    });
});

describe("resolveAccess 'household-lead'", () => {
    test('caller is a household lead → allowed', async () => {
        const lead = session(1);
        if (lead.type === 'session') lead.user.householdLead = true;
        expect((await resolveAccess('household-lead', rctx(lead))).allowed).toBe(true);
    });

    test('authenticated caller who is not a lead → denied', async () => {
        expect((await resolveAccess('household-lead', rctx(session(1)))).allowed).toBe(false);
    });

    test.each(['isSysadmin', 'isBoardMember'] as const)('%s caller who is not a lead → denied', async (flag) => {
        const admin = session(1);
        if (admin.type === 'session') admin.user[flag] = true;
        expect((await resolveAccess('household-lead', rctx(admin))).allowed).toBe(false);
    });

    test('no session → denied', async () => {
        expect((await resolveAccess('household-lead', rctx({ type: 'unauthenticated' }))).allowed).toBe(false);
    });
});

describe("resolveAccess 'certifier'", () => {
    const certifier = (id: number): AuthResult => ({
        type: 'session',
        user: {
            id,
            email: 'c@x.test',
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            toolStatuses: [{ toolId: 1, level: 'MAY_CERTIFY_OTHERS' }],
        },
    });

    test('caller holding a MAY_CERTIFY_OTHERS toolStatus → allowed', async () => {
        expect((await resolveAccess('certifier', rctx(certifier(1)))).allowed).toBe(true);
    });

    test('admin who is not a certifier → allowed (admin bypass)', async () => {
        const admin = session(1);
        if (admin.type === 'session') admin.user.isSysadmin = true;
        expect((await resolveAccess('certifier', rctx(admin))).allowed).toBe(true);
    });

    test('authenticated caller with only a CERTIFIED (not MAY_CERTIFY_OTHERS) status → denied', async () => {
        const u = session(1);
        if (u.type === 'session') u.user.toolStatuses = [{ toolId: 1, level: 'CERTIFIED' }];
        expect((await resolveAccess('certifier', rctx(u))).allowed).toBe(false);
    });

    test('plain authenticated caller (no toolStatuses) → denied', async () => {
        expect((await resolveAccess('certifier', rctx(session(1)))).allowed).toBe(false);
    });

    test('no session → denied', async () => {
        expect((await resolveAccess('certifier', rctx({ type: 'unauthenticated' }))).allowed).toBe(false);
    });
});

describe("resolveAccess 'kiosk'", () => {
    test('kiosk caller → allowed', async () => {
        expect((await resolveAccess('kiosk', rctx({ type: 'kiosk' }))).allowed).toBe(true);
    });

    test('a normal session (not kiosk) → denied', async () => {
        expect((await resolveAccess('kiosk', rctx(session(1)))).allowed).toBe(false);
    });
});

// Finance vocabulary. One persona per audience:
// finance, board, inventory manager, sysadmin-only, a Treehouse Volunteer (keyholder), and a plain
// household member with no role.
describe('finance vocabulary, catalog-viewer FINANCE admission, widened anyRole', () => {
    const as = (flags: Partial<Extract<AuthResult, { type: 'session' }>['user']>): AuthResult => {
        const a = session(1);
        if (a.type === 'session') Object.assign(a.user, flags);
        return a;
    };
    const personas: Record<string, AuthResult> = {
        finance: as({ isFinance: true }),
        board: as({ isBoardMember: true }),
        inventoryManager: as({ isInventoryManager: true }),
        sysadminOnly: as({ isSysadmin: true }),
        volunteer: as({ isKeyholder: true }),
        familyMember: as({ householdId: 7 }),
    };
    const allowed = async (authorize: Authorize, who: string) =>
        (await resolveAccess(authorize, rctx(personas[who]))).allowed;

    test.each([
        ['finance', true], ['board', false], ['sysadminOnly', false], ['volunteer', false], ['familyMember', false],
    ])("'finance' admits %s → %s", async (who, expected) => {
        expect(await allowed('finance', who)).toBe(expected);
    });

    test.each([
        ['finance', true], ['board', true], ['sysadminOnly', false], ['volunteer', false], ['familyMember', false],
    ])("'finance-or-board' admits %s → %s", async (who, expected) => {
        expect(await allowed('finance-or-board', who)).toBe(expected);
    });

    test.each([
        ['finance', true], ['board', true], ['sysadminOnly', true], ['volunteer', true], ['familyMember', false],
    ])("'catalog-viewer' admits %s → %s", async (who, expected) => {
        expect(await allowed('catalog-viewer', who)).toBe(expected);
    });

    test.each<[string, Partial<Extract<AuthResult, { type: 'session' }>['user']>, boolean]>([
        ['a Volunteer Family youth with an ACTIVE membership', { ageBand: 'youth', isVolunteerFamily: true, isActiveOrgMember: true }, true],
        ['a program leader without an ACTIVE membership', { ageBand: 'adult', programsLed: [3], isActiveOrgMember: false }, false],
        ['a program leader with an ACTIVE membership', { ageBand: 'adult', programsLed: [3], isActiveOrgMember: true }, true],
        ['a program volunteer with an ACTIVE membership', { ageBand: 'adult', isProgramVolunteer: true, isActiveOrgMember: true }, true],
        ['FINANCE with no membership', { isFinance: true }, true],
        ['a Google-verified staff account', { email: 'staff@innovationtreehouse.org', hd: 'innovationtreehouse.org', emailVerified: true }, true],
        ['a staff hd claim on an off-domain address', { email: 'u@x.test', hd: 'innovationtreehouse.org', emailVerified: true }, false],
    ])("'catalog-viewer' on %s", async (_who, claims, expected) => {
        expect((await resolveAccess('catalog-viewer', rctx(as(claims)))).allowed).toBe(expected);
    });

    test.each<[string, Partial<Extract<AuthResult, { type: 'session' }>['user']>, boolean]>([
        ['an adult with no role and no membership', { ageBand: 'adult' }, false],
        ['an adult whose membership is not ACTIVE', { ageBand: 'adult', isProgramVolunteer: true, isActiveOrgMember: false }, false],
        ['an adult with an ACTIVE membership and no role', { ageBand: 'adult', isActiveOrgMember: true }, true],
        ['a member of unknown age', { ageBand: 'unknown', isActiveOrgMember: true }, false],
        ['a youth', { ageBand: 'youth' }, false],
        ['a youth with an ACTIVE membership', { ageBand: 'youth', isActiveOrgMember: true }, false],
        ['a youth catalog viewer', { ageBand: 'youth', isVolunteerFamily: true, isActiveOrgMember: true }, false],
        ['a caller of unknown age', { ageBand: 'unknown' }, false],
        ['FINANCE of unknown age', { isFinance: true }, true],
        ['a keyholder youth', { ageBand: 'youth', isKeyholder: true }, true],
        ['a staff-domain account of unknown age with no role', { email: 'staff@innovationtreehouse.org', hd: 'innovationtreehouse.org', emailVerified: true }, true],
        ['a program leader of unknown age', { programsLed: [3], isActiveOrgMember: true }, false],
    ])("'receipt-submitter' on %s", async (_who, claims, expected) => {
        expect((await resolveAccess('receipt-submitter', rctx(as(claims)))).allowed).toBe(expected);
    });

    test("'receipt-submitter' denies a caller with no session", async () => {
        expect((await resolveAccess('receipt-submitter', rctx({ type: 'unauthenticated' }))).allowed).toBe(false);
    });

    test("'catalog-viewer' makes no DB read", async () => {
        prisma.volunteerDesignation.findFirst = jest.fn().mockResolvedValue({ id: 1 });
        expect((await resolveAccess('catalog-viewer', rctx(as({ isActiveOrgMember: true })))).allowed).toBe(false);
        expect(prisma.volunteerDesignation.findFirst).not.toHaveBeenCalled();
    });

    test.each(['finance', 'finance-or-board'] as const)(
        "'%s' denies a caller with no session", async (authorize) => {
            expect((await resolveAccess(authorize, rctx({ type: 'unauthenticated' }))).allowed).toBe(false);
        },
    );

    test.each([
        ['finance', true], ['board', true], ['inventoryManager', true],
        ['sysadminOnly', false], ['volunteer', false], ['familyMember', false],
    ])("anyRole [isInventoryManager, isFinance, isBoardMember] admits %s → %s", async (who, expected) => {
        const authorize: Authorize = { anyRole: ['isInventoryManager', 'isFinance', 'isBoardMember'] };
        expect((await resolveAccess(authorize, rctx(personas[who]))).allowed).toBe(expected);
    });

    test.each([
        ['sysadminOnly', true], ['board', true], ['finance', false], ['volunteer', false], ['familyMember', false],
    ])("a BusinessRole-only anyRole [isSysadmin, isBoardMember] admits %s → %s", async (who, expected) => {
        expect((await resolveAccess({ anyRole: ['isSysadmin', 'isBoardMember'] }, rctx(personas[who]))).allowed).toBe(expected);
    });

    test.each([
        ['finance', true], ['board', false], ['sysadminOnly', false], ['volunteer', false], ['familyMember', false],
    ])("role 'isFinance' held by %s → %s", (who, expected) => {
        expect(callerHoldsRole('isFinance', personas[who], {}, rctx(personas[who]).callerContext)).toBe(expected);
    });
});

/**
 * ops-stg ACCESS GATE. `authorize: 'public'` (case above, line ~220 in access-resolvers.ts)
 * unconditionally returns `{ allowed: true }`, which is exactly right in every normal
 * environment but is precisely the surface that would ship real minors' data to an
 * anonymous `curl` of `GET /api/programs/[id]` on ops-stg. The gate must be checked
 * BEFORE the `authorize` switch, for every authorize value, not only session-gated ones.
 */
describe("resolveAccess — ops-stg access gate (checked ahead of every `authorize` branch)", () => {
    const ORIGINAL_ENV = process.env.CHECKIN_ENV;
    beforeEach(() => { process.env.CHECKIN_ENV = 'stg'; });
    afterEach(() => {
        if (ORIGINAL_ENV === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = ORIGINAL_ENV;
    });

    const orgMember = (): AuthResult => ({
        type: 'session',
        user: {
            id: 1, email: 'org@innovationtreehouse.org',
            isSysadmin: false, isBoardMember: false, isKeyholder: false,
            isBackgroundCheckReviewer: false, isOperations: false,
            isInventoryManager: false,
            hd: 'innovationtreehouse.org', emailVerified: true,
        },
    });
    const nonOrg = (canAccessStaging: boolean): AuthResult => ({
        type: 'session',
        user: {
            id: 2, email: 'stranger@gmail.com',
            isSysadmin: false, isBoardMember: false, isKeyholder: false,
            isBackgroundCheckReviewer: false, isOperations: false,
            isInventoryManager: false,
            hd: 'gmail.com', emailVerified: true, canAccessStaging,
        },
    });

    test("'public' + anonymous (unauthenticated) → DENIED", async () => {
        expect((await resolveAccess('public', rctx({ type: 'unauthenticated' }))).allowed).toBe(false);
    });

    test("'public' + kiosk → DENIED (a kiosk carries no org/flag claims either)", async () => {
        expect((await resolveAccess('public', rctx({ type: 'kiosk' }))).allowed).toBe(false);
    });

    test("'public' + verified org member → allowed", async () => {
        expect((await resolveAccess('public', rctx(orgMember()))).allowed).toBe(true);
    });

    test("'public' + non-org, canAccessStaging false → denied", async () => {
        expect((await resolveAccess('public', rctx(nonOrg(false)))).allowed).toBe(false);
    });

    test("'public' + non-org, canAccessStaging true → allowed (the sysadmin-settable escape hatch)", async () => {
        expect((await resolveAccess('public', rctx(nonOrg(true)))).allowed).toBe(true);
    });

    test("a route-level admin bypass (e.g. isSysadmin) still cannot skip the staging gate", async () => {
        const admin = nonOrg(false);
        if (admin.type === 'session') admin.user.isSysadmin = true;
        // 'program-lead-mentor' grants isAdmin a bypass past ITS OWN check — but the
        // staging gate runs first and denies before that bypass is ever consulted.
        expect((await resolveAccess('program-lead-mentor', rctx(admin, { id: '5' }))).allowed).toBe(false);
    });

    test('is inert outside staging: the same anonymous public request is allowed once CHECKIN_ENV is not stg', async () => {
        process.env.CHECKIN_ENV = 'prod';
        expect((await resolveAccess('public', rctx({ type: 'unauthenticated' }))).allowed).toBe(true);
    });
});

describe('resolveAccess — dev instance org gate', () => {
    const ORIGINAL_ENV = process.env.CHECKIN_ENV;
    const ORIGINAL_URL = process.env.NEXTAUTH_URL;
    beforeEach(() => {
        process.env.CHECKIN_ENV = 'dev';
        process.env.NEXTAUTH_URL = 'https://ops-dev.innovationtreehouse.org';
    });
    afterEach(() => {
        if (ORIGINAL_ENV === undefined) delete process.env.CHECKIN_ENV;
        else process.env.CHECKIN_ENV = ORIGINAL_ENV;
        if (ORIGINAL_URL === undefined) delete process.env.NEXTAUTH_URL;
        else process.env.NEXTAUTH_URL = ORIGINAL_URL;
    });

    const withClaims = (hd: string | null, emailVerified: boolean): AuthResult => {
        const auth = session(3);
        if (auth.type === 'session') Object.assign(auth.user, { hd, emailVerified });
        return auth;
    };

    test("'authenticated' + non-org session → denied", async () => {
        expect((await resolveAccess('authenticated', rctx(withClaims(null, true)))).allowed).toBe(false);
    });

    test("'authenticated' + org hd with emailVerified false → denied", async () => {
        expect((await resolveAccess('authenticated', rctx(withClaims('innovationtreehouse.org', false)))).allowed).toBe(false);
    });

    test("'self' + non-org session on its own id → denied", async () => {
        expect((await resolveAccess('self', rctx(withClaims('example.org', true), { id: '3' }))).allowed).toBe(false);
    });

    test("'public' + non-org session → admitted as an anonymous caller is", async () => {
        expect((await resolveAccess('public', rctx(withClaims(null, true)))).allowed).toBe(true);
        const ctx = rctx(withClaims(null, true));
        expect(callerHoldsRole('unauthenticated', ctx.auth, {}, ctx.callerContext)).toBe(true);
    });

    test("'authenticated' + verified org session (or a persona minted with its claims) → allowed", async () => {
        expect((await resolveAccess('authenticated', rctx(withClaims('innovationtreehouse.org', true)))).allowed).toBe(true);
    });

    test("'kiosk' + kiosk → allowed", async () => {
        expect((await resolveAccess('kiosk', rctx({ type: 'kiosk' }))).allowed).toBe(true);
    });

    test("is off on dev at localhost, as under plain jest: the same non-org session passes 'authenticated'", async () => {
        process.env.NEXTAUTH_URL = 'http://localhost:4000';
        expect((await resolveAccess('authenticated', rctx(withClaims(null, true)))).allowed).toBe(true);
    });

    test("is inert on local: the same non-org session passes 'authenticated'", async () => {
        process.env.CHECKIN_ENV = 'local';
        expect((await resolveAccess('authenticated', rctx(withClaims(null, true)))).allowed).toBe(true);
    });
});
