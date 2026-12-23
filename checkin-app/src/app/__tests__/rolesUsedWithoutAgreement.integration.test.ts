/**
 * @jest-environment node
 */
/**
 * A signed Key Volunteer Agreement is checked when Board, background-check reviewer or
 * Finance is granted, never when the role is used: a holder with no signature that
 * counts still gets the role on their session and is let in by a route that needs it.
 */
import prisma from '@/lib/prisma';
import { authOptions } from '@/lib/auth-options';
import { hasSignedCurrentKva } from '@/lib/membership/keyVolunteerProcess';
import { setRoleFlag, KeyVolunteerAgreementRequiredError, KIND_TO_FLAG } from '@/lib/roles';
import { GET as APPLICATIONS } from '@/app/api/membership-ops/applications/route';
import { GET as REVIEWS } from '@/app/api/membership/reviews/route';
import { GET as PAYMENT_PLANS } from '@/app/api/finance-ops/payment-plans/route';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deletePeopleWithDependents } from '@/test-helpers/membershipCleanup';
import { signedIn } from '@/test-helpers/signedIn';
import { getServerSession } from 'next-auth/next';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/config', () => {
    const actual = jest.requireActual('@/lib/config');
    return { __esModule: true, ...actual, config: { ...actual.config, nextAuthSecret: () => 'test-secret', googleClientId: () => 'gid', googleClientSecret: () => 'gsecret' } };
});

const TAG = 'role-use-no-kva-test';
const USES = [
    ['BOARD', APPLICATIONS, '/api/membership-ops/applications'],
    ['BG_REVIEWER', REVIEWS, '/api/membership/reviews'],
    ['FINANCE', PAYMENT_PLANS, '/api/finance-ops/payment-plans'],
] as const;

type Callbacks = NonNullable<typeof authOptions.callbacks>;
type JwtArgs = Parameters<NonNullable<Callbacks['jwt']>>[0];
type SessionArgs = Parameters<NonNullable<Callbacks['session']>>[0];

describe('using a role that needs a signed Key Volunteer Agreement to be granted', () => {
    async function wipe() {
        const households = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
        await deletePeopleWithDependents(fixtureClient, { householdId: { in: households } });
        await prisma.household.deleteMany({ where: { id: { in: households } } });
    }

    beforeAll(wipe);
    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    const makePerson = async (label: string, roles: ('KEY_VOLUNTEER' | (typeof USES)[number][0])[]) => {
        const { id: householdId } = await prisma.household.create({ data: { name: `${label} ${TAG}` } });
        return fixtureClient.person.create({
            data: { ...signedIn(), name: label, email: `${label}-${TAG}@example.com`.toLowerCase(), householdId, isHouseholdLead: true, isDeclaredAdult: true, roles: { create: roles.map((role) => ({ role })) } },
        });
    };

    /** Signs the person in with the session the app itself builds for them on a request. */
    async function signInAs(person: { id: number; email: string | null }) {
        const token = await authOptions.callbacks!.jwt!({ token: { id: person.id, email: person.email }, account: null } as unknown as JwtArgs);
        const session = await authOptions.callbacks!.session!({ session: { user: {} }, token } as unknown as SessionArgs);
        (getServerSession as jest.Mock).mockResolvedValue(session);
        return session.user as Record<string, unknown>;
    }

    it.each(USES)('a %s holder with no signed agreement still uses the role', async (role, route, path) => {
        const visit = async () => (await route(new Request(`http://localhost:4000${path}`) as never)).status;
        const holder = await makePerson(`holder-${role}`, ['KEY_VOLUNTEER', role]);
        expect(await hasSignedCurrentKva(prisma, holder.id)).toBe(false);

        expect((await signInAs(holder))[KIND_TO_FLAG[role]]).toBe(true);
        expect(await visit()).toBe(200);

        await signInAs(await makePerson(`without-${role}`, ['KEY_VOLUNTEER']));
        expect(await visit()).toBe(403);
    });

    it.each(USES)('%s is refused at the grant without a signed agreement', async (role) => {
        const candidate = await makePerson(`candidate-${role}`, ['KEY_VOLUNTEER']);
        await expect(setRoleFlag(prisma, candidate.id, KIND_TO_FLAG[role], true, { system: 'system:dev-seed' })).rejects.toBeInstanceOf(KeyVolunteerAgreementRequiredError);
    });
});
