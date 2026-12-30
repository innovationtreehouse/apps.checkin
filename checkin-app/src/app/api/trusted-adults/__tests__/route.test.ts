/**
 * @jest-environment node
 *
 * POST /api/trusted-adults is session-only: a kiosk-signed request is refused before the
 * handler runs, and a session discloses only for the caller's own household, and only as its lead.
 */

import { getServerSession } from 'next-auth/next';
import { getKioskPublicKeys, verifyKioskSignature } from '@/lib/verify-kiosk';
import { assertHouseholdLead, createTrustedAdult, TrustedAdultError } from '@/lib/trusted-adult/service';
import { POST } from '@/app/api/trusted-adults/route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/verify-kiosk', () => ({
    getKioskPublicKeys: jest.fn(),
    verifyKioskSignature: jest.fn(),
}));
jest.mock('@/lib/trusted-adult/service', () => ({
    ...jest.requireActual('@/lib/trusted-adult/service'),
    assertHouseholdLead: jest.fn(),
    createTrustedAdult: jest.fn(),
}));

const body = { householdId: 10, trustedAdultName: 'Grandma', familyContext: 'Maternal grandmother.' };
const post = (headers: Record<string, string> = {}, payload: object = body) =>
    new Request('http://localhost/api/trusted-adults', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(payload),
    });

beforeEach(() => {
    jest.clearAllMocks();
    (getKioskPublicKeys as jest.Mock).mockReturnValue(['key']);
    (verifyKioskSignature as jest.Mock).mockReturnValue({ ok: true });
    (getServerSession as jest.Mock).mockResolvedValue(null);
    (assertHouseholdLead as jest.Mock).mockResolvedValue(undefined);
    (createTrustedAdult as jest.Mock).mockResolvedValue({ id: 5 });
});

describe('POST /api/trusted-adults', () => {
    it('refuses a validly kiosk-signed request', async () => {
        const res = await POST(post({ 'x-kiosk-signature': 'sig' }));

        expect(res.status).toBe(403);
        expect(createTrustedAdult).not.toHaveBeenCalled();
    });

    it("creates for the signed-in member's own household", async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 3, householdId: 10 } });

        const res = await POST(post());

        expect(res.status).toBe(201);
        expect(assertHouseholdLead).toHaveBeenCalledWith(10, 3);
        expect(createTrustedAdult).toHaveBeenCalledWith(
            expect.objectContaining({ householdId: 10, disclosedById: 3, origin: 'SELF_DISCLOSED' }),
        );
    });

    it.each([
        ['a Board member', { isBoardMember: true }],
        ['a sysadmin', { isSysadmin: true }],
    ])("refuses %s naming another household's trusted adult", async (_who, role) => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 3, householdId: 10, ...role } });

        const res = await POST(post({}, { ...body, householdId: 99 }));

        expect(res.status).toBe(403);
        expect(createTrustedAdult).not.toHaveBeenCalled();
    });

    it.each([
        ['a body that is not JSON', 'not json'],
        ['no name', JSON.stringify({ familyContext: 'Maternal grandmother.' })],
        ['no explanation', JSON.stringify({ trustedAdultName: 'Grandma' })],
    ])('refuses %s and creates nothing', async (_what, payload) => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 3, householdId: 10 } });

        const res = await POST(new Request('http://localhost/api/trusted-adults', { method: 'POST', body: payload }));

        expect(res.status).toBe(400);
        expect(createTrustedAdult).not.toHaveBeenCalled();
    });

    it('refuses a caller with no household', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 3, householdId: null } });

        const res = await POST(post());

        expect(res.status).toBe(403);
        expect(createTrustedAdult).not.toHaveBeenCalled();
    });

    it('refuses a household member who is not a lead', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 4, householdId: 10 } });
        (assertHouseholdLead as jest.Mock).mockRejectedValue(
            new TrustedAdultError('forbidden', 'You must be a lead of this household.'),
        );

        const res = await POST(post());

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'You must be a lead of this household.', code: 'forbidden' });
        expect(assertHouseholdLead).toHaveBeenCalledWith(10, 4);
        expect(createTrustedAdult).not.toHaveBeenCalled();
    });
});
