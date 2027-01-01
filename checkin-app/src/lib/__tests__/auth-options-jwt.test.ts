/**
 * @jest-environment node
 */
/**
 * Privilege-revocation tests for the jwt() callback in auth-options.ts.
 *
 * The jwt() callback is the PRIMARY enforcement path for revocation: on every token refresh
 * (no `user` present, `token.id` set) it re-looks-up the participant and re-stamps authority
 * claims, so a deleted account or a board "Deny Membership" loses access within the refresh
 * window instead of when the JWT ages out. authClaims.test.ts covers the pure claim-stamper
 * (assignParticipantClaims) in isolation; this drives the callback WIRING around it.
 *
 * prisma is mocked (no DB). withAuroraResumeRetry passes through — it only retries on P1001,
 * which a mocked findUnique never throws. assignParticipantClaims is the REAL implementation so
 * we exercise the actual stamping the callback relies on.
 */

import prisma from '@/lib/prisma';
import { config, ORG_DOMAIN } from '@/lib/config';
import { addFoundingHouseholdLead, householdLeadIds } from '@/lib/household/leads';

// Real ORG_DOMAIN/evaluateMint; settable env predicates so auth-options constructs cleanly
// (GoogleProvider reads the client env at module load).
jest.mock('@/lib/config', () => {
    const actual = jest.requireActual('@/lib/config');
    return {
        __esModule: true,
        ...actual,
        config: {
            ...actual.config,
            checkinEnv: jest.fn(() => 'dev'),
            isDevInstance: jest.fn(() => true),
            isProd: jest.fn(() => false),
            nextAuthSecret: jest.fn(() => 'test-secret'),
            googleClientId: jest.fn(() => 'gid'),
            googleClientSecret: jest.fn(() => 'gsecret'),
        },
    };
});

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn(), create: jest.fn() },
        household: { create: jest.fn() },
        personRole: { count: jest.fn().mockResolvedValue(0) },
        auditLog: { count: jest.fn().mockResolvedValue(0) },
        // createParticipantWithHousehold mints the person id through
        // mintPersonId(tx), which is one $queryRaw on the tx client.
        $queryRaw: jest.fn().mockResolvedValue([{ value: 2503 }]),
        $executeRaw: jest.fn(),
        personMailAlias: { findMany: jest.fn().mockResolvedValue([]) },
        $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prismaMockTx)),
    },
}));

jest.mock('@/lib/household/leads', () => ({ addFoundingHouseholdLead: jest.fn(), householdLeadIds: jest.fn() }));
jest.mock('@/lib/household/archiveAction', () => ({ unarchiveOnSignIn: jest.fn() }));
jest.mock('@/lib/household/archived', () => ({
    ...jest.requireActual('@/lib/household/archived'),
    householdWithMembership: jest.fn(),
}));

// The org's calendar day the callback stamps the age band against.
const mockOrgToday = jest.fn(async () => new Date('2026-10-12T00:00:00.000Z'));
jest.mock('@/lib/appSettings', () => ({ orgToday: () => mockOrgToday() }));

// setRoleFlag's write-choke-point plumbing (matrix + last-board guard + the PersonRole
// upsert/mirror dual-write) has its own integration coverage (adminRolesAPI.integration.test.ts);
// this file only drives the jwt() callback WIRING around it, so it's mocked here like
// addFoundingHouseholdLead above.
jest.mock('@/lib/roles', () => ({
    ...jest.requireActual('@/lib/roles'),
    setRoleFlag: jest.fn(),
}));
jest.mock('@/lib/changeNotices', () => ({ enqueueRoleChanges: jest.fn().mockResolvedValue([31]) }));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn().mockResolvedValue(undefined) }));

import { authOptions, PERSONA_MINT_PROVIDER_ID, SESSION_EXPIRED, SESSION_MAX_AGE_SECONDS } from '@/lib/auth-options';
import { FLAG_TO_KIND, type RoleFlag } from '@/lib/roles';
import { unarchiveOnSignIn } from '@/lib/household/archiveAction';
import { householdWithMembership } from '@/lib/household/archived';

const mockFindUnique = (prisma as unknown as { person: { findUnique: jest.Mock } })
    .person.findUnique;
const mockUpdate = (prisma as unknown as { person: { update: jest.Mock } })
    .person.update;
const mockCheckinEnv = config.checkinEnv as jest.Mock;

// The transaction client the `$transaction` mock above hands to its callback — same object as
// `prisma` itself is fine here since createParticipantWithHousehold only touches household, participant and mail aliases.
const prismaMockTx = prisma as unknown as { household: { create: jest.Mock }; person: { create: jest.Mock } };

type JwtCallback = NonNullable<NonNullable<typeof authOptions.callbacks>['jwt']>;
const jwt: JwtCallback = authOptions.callbacks!.jwt!;
type SessionCallback = NonNullable<NonNullable<typeof authOptions.callbacks>['session']>;
const session: SessionCallback = authOptions.callbacks!.session!;

// Minimal args the callback ignores on the refresh path (no google/persona provider).
function callRefresh(token: Record<string, unknown>) {
    return jwt({ token: { email: 'p@example.com', ...token }, account: null, profile: undefined } as unknown as Parameters<JwtCallback>[0]);
}

function dbParticipant(overrides: Record<string, unknown> = {}) {
    const merged = {
        id: 7,
        email: 'p@example.com',
        isSysadmin: true,
        isKeyholder: true,
        isBoardMember: true,
        isBackgroundCheckReviewer: true,
        householdId: 99,
        toolStatuses: [{ toolId: 1, level: 'CERTIFIED' }],
        household: { orgMembership: { status: 'ACTIVE' } },
        canAccessStaging: false,
        ...overrides,
    } as Record<string, unknown>;
    // Claims derive from `roles` (PersonRole rows), not the boolean columns —
    // translate this fixture's flat flags into the shape auth-options actually reads.
    const roles = (Object.keys(FLAG_TO_KIND) as RoleFlag[])
        .filter((flag) => merged[flag])
        .map((flag) => ({ role: FLAG_TO_KIND[flag] }));
    return { ...merged, roles };
}

beforeEach(() => {
    jest.clearAllMocks();
});

describe('jwt() callback — revocation enforcement on refresh', () => {
    it('deleted participant (findUnique → null, token.id set) ⇒ returns an empty token', async () => {
        mockFindUnique.mockResolvedValue(null);

        const result = await callRefresh({
            id: 7,
            isSysadmin: true,
            isKeyholder: true,
            isBoardMember: true,
            isBackgroundCheckReviewer: true,
        });

        // Fails closed: no identity, no roles carried forward.
        expect(result).toEqual({});
        expect((result as { id?: unknown }).id).toBeUndefined();
        expect((result as { isSysadmin?: unknown }).isSysadmin).toBeUndefined();
    });

    it('email changed since sign-in ⇒ returns an empty token', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ email: 'new@example.com' }));

        const result = await callRefresh({ id: 7, email: 'p@example.com', isBoardMember: true });

        expect(result).toEqual({});
    });

    it('token carries no email while the person has one ⇒ returns an empty token', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());

        const result = await callRefresh({ id: 7, email: undefined, isBoardMember: true });

        expect(result).toEqual({});
    });

    it('same email in different case ⇒ session kept', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());

        const result = (await callRefresh({ id: 7, email: 'P@Example.com' })) as Record<string, unknown>;

        expect(result.id).toBe(7);
    });

    it('DENIED membership ⇒ denied=true and every role flag forced false', async () => {
        mockFindUnique.mockResolvedValue(
            dbParticipant({ household: { orgMembership: { status: 'DENIED' } } }),
        );

        const result = (await callRefresh({
            id: 7,
            isSysadmin: true,
            isKeyholder: true,
            isBoardMember: true,
            isBackgroundCheckReviewer: true,
        })) as Record<string, unknown>;

        expect(result.denied).toBe(true);
        expect(result.isSysadmin).toBe(false);
        expect(result.isKeyholder).toBe(false);
        expect(result.isBoardMember).toBe(false);
        expect(result.isBackgroundCheckReviewer).toBe(false);
        expect(result.toolStatuses).toEqual([]);
        // Identity preserved so the /access-denied gate can still resolve the session.
        expect(result.id).toBe(7);
    });

    it('active isSysadmin ⇒ role flags re-stamped true', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());

        const result = (await callRefresh({
            id: 7,
            // Token came in with roles already stripped — refresh must restore them from the DB.
            isSysadmin: false,
            isKeyholder: false,
        })) as Record<string, unknown>;

        expect(mockFindUnique).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: 7 } }),
        );
        expect(result.denied).toBe(false);
        expect(result.isSysadmin).toBe(true);
        expect(result.isKeyholder).toBe(true);
        expect(result.isBoardMember).toBe(true);
        expect(result.isBackgroundCheckReviewer).toBe(true);
        expect(result.toolStatuses).toEqual([{ toolId: 1, level: 'CERTIFIED' }]);
    });

    it('roles removed since the last refresh ⇒ each flag forced false, session kept', async () => {
        const removed = { isSysadmin: false, isBoardMember: false, isKeyholder: false, isBackgroundCheckReviewer: false };
        mockFindUnique.mockResolvedValue(dbParticipant(removed));

        const result = await callRefresh({
            id: 7,
            isSysadmin: true,
            isBoardMember: true,
            isKeyholder: true,
            isBackgroundCheckReviewer: true,
        });

        expect(result).toMatchObject({ id: 7, email: 'p@example.com', denied: false, ...removed });
    });

    it("re-stamps the age band against the org's day, not a compiled-in zone", async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ dateOfBirth: new Date('2008-10-12T00:00:00.000Z'), isDeclaredAdult: false }));

        mockOrgToday.mockResolvedValueOnce(new Date('2026-10-12T00:00:00.000Z'));
        expect(((await callRefresh({ id: 7 })) as Record<string, unknown>).ageBand).toBe('adult');

        mockOrgToday.mockResolvedValueOnce(new Date('2026-10-11T00:00:00.000Z'));
        expect(((await callRefresh({ id: 7 })) as Record<string, unknown>).ageBand).toBe('youth');
    });

    it('re-stamps canAccessStaging from the DB column on refresh (ops-stg gate)', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ canAccessStaging: true }));

        const result = (await callRefresh({ id: 7, canAccessStaging: false })) as Record<string, unknown>;

        expect(result.canAccessStaging).toBe(true);
    });

    it('no token.id and no user ⇒ no DB lookup, token passed through untouched', async () => {
        const signedInAt = Math.floor(Date.now() / 1000);
        const result = await callRefresh({ hd: 'x', emailVerified: true, signedInAt });

        expect(mockFindUnique).not.toHaveBeenCalled();
        expect(result).toEqual({ email: 'p@example.com', hd: 'x', emailVerified: true, signedInAt });
    });
});

describe('jwt() callback — absolute session lifetime', () => {
    const nowSeconds = () => Math.floor(Date.now() / 1000);

    it('stamps signedInAt at sign-in', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());
        const before = nowSeconds();

        const result = (await jwt({
            token: {},
            user: { email: 'p@example.com' },
            account: { provider: 'google' },
            profile: { email_verified: true },
        } as unknown as Parameters<JwtCallback>[0])) as Record<string, unknown>;

        expect(result.signedInAt).toBeGreaterThanOrEqual(before);
    });

    it('keeps refreshing a session younger than the limit', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());
        const signedInAt = nowSeconds() - SESSION_MAX_AGE_SECONDS + 60;

        const result = (await callRefresh({ id: 7, signedInAt })) as Record<string, unknown>;

        expect(result.id).toBe(7);
        expect(result.isSysadmin).toBe(true);
        expect(result.signedInAt).toBe(signedInAt);
    });

    it('ends a session once the limit passes, however recently it refreshed', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());

        // NextAuth clears the session cookie when the jwt callback throws.
        await expect(callRefresh({
            id: 7, isSysadmin: true, signedInAt: nowSeconds() - SESSION_MAX_AGE_SECONDS,
        })).rejects.toThrow(SESSION_EXPIRED);
        expect(mockFindUnique).not.toHaveBeenCalled();
    });

    it('a persona mint inherits the caller sign-in time instead of restarting it', async () => {
        const signedInAt = nowSeconds() - SESSION_MAX_AGE_SECONDS + 60;

        const result = (await jwt({
            token: {},
            user: { impersonatedBy: 'real@innovationtreehouse.org', signedInAt },
            account: { provider: PERSONA_MINT_PROVIDER_ID },
            profile: undefined,
        } as unknown as Parameters<JwtCallback>[0])) as Record<string, unknown>;

        expect(result.signedInAt).toBe(signedInAt);
    });

    it('starts the clock on a token that predates signedInAt', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());
        const before = nowSeconds();

        const result = (await callRefresh({ id: 7 })) as Record<string, unknown>;

        expect(result.id).toBe(7);
        expect(result.signedInAt).toBeGreaterThanOrEqual(before);
    });
});

describe('jwt() callback — age step', () => {
    const owesAge = { ageStepPending: true, isHouseholdLead: false, dateOfBirth: null, isDeclaredAdult: false, ageToCome: null };
    const signIn = () => jwt({
        token: {},
        user: { email: 'p@example.com' },
        account: { provider: 'google' },
        profile: { email_verified: true },
    } as unknown as Parameters<JwtCallback>[0]);

    it.each([
        ['sign-in', signIn],
        ['refresh', () => callRefresh({ id: 7 })],
    ])('on %s, asks a non-lead who left sign-up at the age step only while their household has no lead', async (_branch, run) => {
        mockFindUnique.mockResolvedValue(dbParticipant(owesAge));

        jest.mocked(householdLeadIds).mockResolvedValueOnce([8]);
        expect(await run()).toMatchObject({ id: 7, ageStepPending: false });
        expect(householdLeadIds).toHaveBeenCalledWith(prisma, 99);

        jest.mocked(householdLeadIds).mockResolvedValueOnce([]);
        expect(await run()).toMatchObject({ id: 7, ageStepPending: true });
    });

    it('asks a lead with no age on file without reading who leads', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ ...owesAge, isHouseholdLead: true }));

        expect(await callRefresh({ id: 7 })).toMatchObject({ ageStepPending: true });
        expect(householdLeadIds).not.toHaveBeenCalled();
    });
});

describe('jwt() callback — Treehouse Volunteer inputs', () => {
    it('loads one ProgramVolunteer row on an unfinished program and stamps the volunteer inputs', async () => {
        mockFindUnique.mockResolvedValue({
            ...dbParticipant({ household: { orgMembership: { status: 'ACTIVE', isVolunteerFamily: true } } }),
            programVolunteers: [{ programId: 4 }],
        });
        const token = await callRefresh({ id: 7 });

        expect(mockFindUnique.mock.calls[0][0].include.programVolunteers).toEqual({ where: { program: { phase: { not: 'FINISHED' } } }, select: { programId: true }, take: 1 });
        expect(token).toMatchObject({ isProgramVolunteer: true, isVolunteerFamily: true, isActiveOrgMember: true });
    });

    it('surfaces the inputs on the session', async () => {
        const result = await session({
            session: { user: {}, expires: '' },
            token: { id: 7, isProgramVolunteer: true, isVolunteerFamily: false, isActiveOrgMember: true },
        } as unknown as Parameters<SessionCallback>[0]);

        expect(result.user).toMatchObject({ isProgramVolunteer: true, isVolunteerFamily: false, isActiveOrgMember: true });
    });
});

describe('jwt() callback — initial sign-in branch (user present)', () => {
    it('stamps claims from the participant resolved by user.email', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ isSysadmin: true }));

        const result = (await jwt({
            token: {},
            user: { email: 'p@example.com' },
            account: { provider: 'google' },
            profile: { email_verified: true },
        } as unknown as Parameters<JwtCallback>[0])) as Record<string, unknown>;

        // Resolved by email on sign-in (not by id).
        expect(mockFindUnique).toHaveBeenCalledWith(
            expect.objectContaining({ where: { email: 'p@example.com' } }),
        );
        expect(result.id).toBe(7);
        expect(result.isSysadmin).toBe(true);
        expect(result.denied).toBe(false);
        // Google hosted-domain claims captured for the dev gate.
        expect(result.emailVerified).toBe(true);
    });

    it('lowercases a mixed-case user.email before the lookup (read normalization)', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ isSysadmin: false }));

        await jwt({
            token: {},
            user: { email: 'John.Doe@Example.com' },
            account: { provider: 'google' },
            profile: { email_verified: true },
        } as unknown as Parameters<JwtCallback>[0]);

        // Stored emails are lowercased on write, so the sign-in lookup key must be too —
        // otherwise Google's casing misses the row and NextAuth mints a duplicate.
        expect(mockFindUnique).toHaveBeenCalledWith(
            expect.objectContaining({ where: { email: 'john.doe@example.com' } }),
        );
    });

    // Signs boss@example.com in with BOOTSTRAP_SYSADMINS set, against a system holding
    // `sysadmins` SYSADMIN rows and `revocations` past isSysadmin revocations for this person.
    async function bootstrapSignIn(sysadmins: number, revocations: number, householdJoinPending = false) {
        const prevEnv = process.env.BOOTSTRAP_SYSADMINS;
        process.env.BOOTSTRAP_SYSADMINS = 'Boss@Example.com';
        let freshJwt!: JwtCallback;
        let freshSetRoleFlag!: jest.Mock;
        let freshEnqueueRoleChanges!: jest.Mock;
        let freshDeliverOutbox!: jest.Mock;
        try {
            jest.isolateModules(() => {
                // Fresh module registry so BOOTSTRAP_SYSADMINS is re-read from the env just set above.
                const freshPrisma = (jest.requireMock('@/lib/prisma') as {
                    default: {
                        person: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock };
                        personRole: { count: jest.Mock };
                        auditLog: { count: jest.Mock };
                    };
                }).default;
                freshPrisma.person.findUnique.mockResolvedValue(dbParticipant({ isSysadmin: false, email: 'boss@example.com', householdJoinPending }));
                // The adapter links the account before this callback runs.
                freshPrisma.person.findUniqueOrThrow.mockResolvedValue({ householdJoinPending, _count: { accounts: 1 } });
                freshPrisma.personRole.count.mockResolvedValue(sysadmins);
                freshPrisma.auditLog.count.mockResolvedValue(revocations);
                freshSetRoleFlag = (jest.requireMock('@/lib/roles') as { setRoleFlag: jest.Mock }).setRoleFlag;
                freshSetRoleFlag.mockResolvedValue({ changed: true, before: false, after: true, recallRequestIds: [], auditId: 55 });
                freshEnqueueRoleChanges = (jest.requireMock('@/lib/changeNotices') as { enqueueRoleChanges: jest.Mock }).enqueueRoleChanges;
                freshDeliverOutbox = (jest.requireMock('@/lib/emailOutbox') as { deliverOutbox: jest.Mock }).deliverOutbox;
                freshJwt = (jest.requireActual('@/lib/auth-options') as typeof import('@/lib/auth-options')).authOptions.callbacks!.jwt!;
            });

            const result = (await freshJwt({
                token: {},
                user: { email: 'boss@example.com' },
                account: { provider: 'google' },
                profile: { email_verified: true },
            } as unknown as Parameters<JwtCallback>[0])) as Record<string, unknown>;
            return { result, setRoleFlag: freshSetRoleFlag, enqueueRoleChanges: freshEnqueueRoleChanges, deliverOutbox: freshDeliverOutbox };
        } finally {
            process.env.BOOTSTRAP_SYSADMINS = prevEnv;
        }
    }

    it('promotes a BOOTSTRAP_SYSADMINS email to isSysadmin while no sysadmin exists', async () => {
        const { result, setRoleFlag, enqueueRoleChanges, deliverOutbox } = await bootstrapSignIn(0, 0);

        // Env comparison is case-insensitive (BOOTSTRAP_SYSADMINS is lowercased on parse).
        // The bootstrap promotion routes through the same write choke point every role
        // grant uses (lib/roles.ts setRoleFlag), which writes the AuditLog row under this
        // named system actor.
        expect(setRoleFlag).toHaveBeenCalledWith(
            expect.anything(),
            7,
            'isSysadmin',
            true,
            { system: 'system:bootstrap-sysadmin' },
        );
        expect(result.isSysadmin).toBe(true);
        expect(enqueueRoleChanges).toHaveBeenCalledWith(expect.anything(), [{ personId: 7, flag: 'isSysadmin', on: true, changeId: 55 }]);
        expect(deliverOutbox).toHaveBeenCalledWith([31]);
    });

    it('does not promote a BOOTSTRAP_SYSADMINS email once any sysadmin exists', async () => {
        const { result, setRoleFlag, enqueueRoleChanges } = await bootstrapSignIn(1, 0);

        expect(setRoleFlag).not.toHaveBeenCalled();
        expect(enqueueRoleChanges).not.toHaveBeenCalled();
        expect(result.isSysadmin).toBe(false);
    });

    it('signs in a BOOTSTRAP_SYSADMINS email with an open household question, without the role', async () => {
        const { result, setRoleFlag } = await bootstrapSignIn(0, 0, true);

        expect(setRoleFlag).not.toHaveBeenCalled();
        expect(result.isSysadmin).toBe(false);
    });

    it('never re-grants a BOOTSTRAP_SYSADMINS email whose isSysadmin was revoked', async () => {
        const { result, setRoleFlag } = await bootstrapSignIn(0, 1);

        expect(setRoleFlag).not.toHaveBeenCalled();
        expect(result.isSysadmin).toBe(false);
    });

    it('does not re-promote a participant already isSysadmin', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ isSysadmin: true }));

        await jwt({
            token: {},
            user: { email: 'p@example.com' },
            account: { provider: 'google' },
            profile: { email_verified: true },
        } as unknown as Parameters<JwtCallback>[0]);

        expect(mockUpdate).not.toHaveBeenCalled();
    });
});

describe('jwt() callback — persona-mint sign-in branch', () => {
    it('stamps impersonatedBy + org gate claims when checkinEnv is dev, and skips the participant lookup for a guest mint (no user.email)', async () => {
        const result = (await jwt({
            token: {},
            user: { impersonatedBy: 'real@innovationtreehouse.org' },
            account: { provider: PERSONA_MINT_PROVIDER_ID },
            profile: undefined,
        } as unknown as Parameters<JwtCallback>[0])) as Record<string, unknown>;

        expect(result.impersonatedBy).toBe('real@innovationtreehouse.org');
        expect(result.hd).toBe(ORG_DOMAIN);
        expect(result.emailVerified).toBe(true);
        expect(mockFindUnique).not.toHaveBeenCalled();
    });

    it('does not carry the dev-instance gate claims when checkinEnv is not dev', async () => {
        mockCheckinEnv.mockReturnValueOnce('local');

        const result = (await jwt({
            token: {},
            user: { impersonatedBy: null },
            account: { provider: PERSONA_MINT_PROVIDER_ID },
            profile: undefined,
        } as unknown as Parameters<JwtCallback>[0])) as Record<string, unknown>;

        expect(result.impersonatedBy).toBeNull();
        expect(result.hd).toBeUndefined();
        expect(result.emailVerified).toBeUndefined();
    });
});

describe('session() callback', () => {
    it('copies token claims onto session.user, applying every `?? default` fallback', async () => {
        const result = await session({
            session: { user: {}, expires: '2099-01-01' },
            token: { id: 7 },
        } as unknown as Parameters<SessionCallback>[0]);

        const user = (result as unknown as { user: Record<string, unknown> }).user;
        expect(user.id).toBe(7);
        expect(user.denied).toBe(false);
        expect(user.householdLead).toBe(false);
        expect(user.programsLed).toEqual([]);
        expect(user.toolStatuses).toEqual([]);
        expect(user.impersonatedBy).toBeNull();
        expect(user.hd).toBeNull();
        expect(user.emailVerified).toBe(false);
        expect(user.canAccessStaging).toBe(false);
    });

    it('prefers explicit token values over the `??` defaults', async () => {
        const result = await session({
            session: { user: {}, expires: '2099-01-01' },
            token: {
                id: 7,
                denied: true,
                householdLead: true,
                programsLed: [1, 2],
                toolStatuses: [{ toolId: 1, level: 'CERTIFIED' }],
                impersonatedBy: 'real@x.org',
                hd: ORG_DOMAIN,
                emailVerified: true,
                canAccessStaging: true,
            },
        } as unknown as Parameters<SessionCallback>[0]);

        const user = (result as unknown as { user: Record<string, unknown> }).user;
        expect(user.denied).toBe(true);
        expect(user.householdLead).toBe(true);
        expect(user.programsLed).toEqual([1, 2]);
        expect(user.impersonatedBy).toBe('real@x.org');
        expect(user.hd).toBe(ORG_DOMAIN);
        expect(user.canAccessStaging).toBe(true);
    });

    it('is a no-op when session.user is absent', async () => {
        const bareSession = { expires: '2099-01-01' };
        const result = await session({
            session: bareSession,
            token: { id: 7 },
        } as unknown as Parameters<SessionCallback>[0]);

        expect(result).toEqual(bareSession);
    });
});

describe('Google provider profile() mapper', () => {
    it('maps a Google profile onto the NextAuth user shape', () => {
        // next-auth's GoogleProvider() factory returns its OWN default `.profile` at the top level
        // and stashes our config (including the real custom `profile`) under `.options` — same
        // wrapping auth-options-authorize.test.ts already relies on for the persona-mint provider.
        const google = authOptions.providers.find(
            (p) => (p as unknown as { id?: string }).id === 'google',
        ) as unknown as { options: { profile: (p: Record<string, unknown>) => unknown } };

        const mapped = google.options.profile({ sub: 'g-123', name: 'Ann', email: 'ann@x.org', picture: 'http://img/ann.png' });

        expect(mapped).toEqual({
            id: 'g-123',
            name: 'Ann',
            email: 'ann@x.org',
            image: 'http://img/ann.png',
            googleId: 'g-123',
        });
    });
});

describe('adapter — createUser / getUser (Participant.id is an Int, NextAuth IDs are strings)', () => {
    it('getUser: parses a numeric string id and stringifies the result', async () => {
        mockFindUnique.mockResolvedValue({ id: 7, email: 'p@example.com', name: 'P' });

        const user = await (authOptions.adapter!.getUser as (id: string) => Promise<unknown>)('7');

        expect(mockFindUnique).toHaveBeenCalledWith({ where: { id: 7 } });
        expect(user).toEqual({ id: '7', email: 'p@example.com', name: 'P' });
    });

    it('getUser: returns null for a non-numeric id without querying the DB', async () => {
        const user = await (authOptions.adapter!.getUser as (id: string) => Promise<unknown>)('not-a-number');

        expect(mockFindUnique).not.toHaveBeenCalled();
        expect(user).toBeNull();
    });

    it('getUser: returns null when no participant matches', async () => {
        mockFindUnique.mockResolvedValue(null);

        const user = await (authOptions.adapter!.getUser as (id: string) => Promise<unknown>)('7');

        expect(user).toBeNull();
    });

    it('createUser: creates a Household + Participant in one transaction, adds the household lead, and stringifies the id', async () => {
        (prismaMockTx.household.create as jest.Mock).mockResolvedValue({ id: 55 });
        (prismaMockTx.person.create as jest.Mock).mockResolvedValue({ id: 9, email: 'new@x.org', name: 'New Person' });

        const created = await (authOptions.adapter!.createUser as (u: Record<string, unknown>) => Promise<unknown>)({
            name: 'New Person',
            email: 'new@x.org',
        });

        expect(prismaMockTx.household.create).toHaveBeenCalledWith({ data: { name: 'New Person' } });
        expect(prismaMockTx.person.create).toHaveBeenCalledWith({
            data: { name: 'New Person', email: 'new@x.org', ageStepPending: true, id: 2503, householdId: 55 },
        });
        expect(addFoundingHouseholdLead).toHaveBeenCalledWith(expect.anything(), 55, 9);
        expect(created).toEqual({ id: '9', email: 'new@x.org', name: 'New Person' });
    });

    it('createUser: defaults email to "" when the participant has none', async () => {
        (prismaMockTx.household.create as jest.Mock).mockResolvedValue({ id: 56 });
        (prismaMockTx.person.create as jest.Mock).mockResolvedValue({ id: 10, email: null, name: 'No Email' });

        const created = await (authOptions.adapter!.createUser as (u: Record<string, unknown>) => Promise<unknown>)({
            name: 'No Email',
        });

        expect((created as { email: string }).email).toBe('');
    });
});

describe('jwt() callback — a sign-in unarchives the household', () => {
    const mockUnarchive = unarchiveOnSignIn as jest.Mock;
    const mockHouseholdWithMembership = householdWithMembership as jest.Mock;

    async function signIn(provider = 'google', impersonatedBy?: string) {
        return (await jwt({
            token: {},
            user: { email: 'p@example.com', impersonatedBy },
            account: { provider },
            profile: { email_verified: true },
        } as unknown as Parameters<JwtCallback>[0])) as Record<string, unknown>;
    }

    it('unarchives an archived household (read as null) before stamping claims', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ household: null }));
        mockUnarchive.mockResolvedValue(true);
        mockHouseholdWithMembership.mockResolvedValue({ orgMembership: { status: 'ACTIVE' } });

        const result = await signIn();

        expect(mockUnarchive).toHaveBeenCalledWith(99, 7);
        expect(mockUnarchive.mock.invocationCallOrder[0]).toBeLessThan(mockHouseholdWithMembership.mock.invocationCallOrder[0]);
        expect(result.id).toBe(7);
        expect(result.denied).toBe(false);
    });

    it('a first sign-in into an archived household unarchives it and keeps the join question open', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ household: null, householdJoinPending: true, roles: [] }));
        mockUnarchive.mockResolvedValue(true);
        mockHouseholdWithMembership.mockResolvedValue({ orgMembership: null });

        const result = await signIn();

        expect(mockUnarchive).toHaveBeenCalledWith(99, 7);
        expect(result.householdJoinPending).toBe(true);
    });

    it('a denied, archived household stays locked out', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ household: null }));
        mockUnarchive.mockResolvedValue(false);
        mockHouseholdWithMembership.mockResolvedValue({ orgMembership: { status: 'DENIED' } });

        const result = await signIn();

        expect(result.denied).toBe(true);
        expect(result.isSysadmin).toBe(false);
    });

    it('leaves a live household alone', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant());

        await signIn();

        expect(mockUnarchive).not.toHaveBeenCalled();
    });

    it('does not unarchive on a token refresh', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ household: null }));
        mockHouseholdWithMembership.mockResolvedValue({ orgMembership: { status: 'ACTIVE' } });

        await callRefresh({ id: 7 });

        expect(mockUnarchive).not.toHaveBeenCalled();
    });

    it('does not unarchive when a dev impersonates the member', async () => {
        mockFindUnique.mockResolvedValue(dbParticipant({ household: null }));
        mockHouseholdWithMembership.mockResolvedValue({ orgMembership: { status: 'ACTIVE' } });

        await signIn(PERSONA_MINT_PROVIDER_ID, 'dev@example.org');

        expect(mockUnarchive).not.toHaveBeenCalled();
    });
});
