/**
 * @jest-environment node
 *
 * Who GET /api/kioskdisplay/certifications admits: the kiosk, sysadmin, Board,
 * keyholders and a tool certifier in an active member household. A plain member is refused.
 */
import { GET } from '@/app/api/kioskdisplay/certifications/route';
import { getServerSession } from 'next-auth/next';
import { getKioskPublicKeys, verifyKioskSignature } from '@/lib/verify-kiosk';
import { getKioskCertifications } from '@/lib/getKioskCertifications';
import type { AuthenticatedUser } from '@/types/auth';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/verify-kiosk', () => ({
    getKioskPublicKeys: jest.fn(),
    verifyKioskSignature: jest.fn(),
}));
jest.mock('@/lib/getKioskCertifications', () => ({
    getKioskCertifications: jest.fn(),
}));

const mockSession = getServerSession as jest.Mock;
const mockPubKeys = getKioskPublicKeys as jest.Mock;
const mockVerify = verifyKioskSignature as jest.Mock;
const mockCerts = getKioskCertifications as jest.Mock;

const url = 'http://localhost/api/kioskdisplay/certifications?limit_to_present=false';
const sessionReq = () => new Request(url);
const kioskReq = () => new Request(url, { headers: { 'x-kiosk-signature': 'sig' } });

function user(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
    return { id: 1, householdId: 10, toolStatuses: [], ...overrides } as AuthenticatedUser;
}

beforeEach(() => {
    jest.clearAllMocks();
    mockPubKeys.mockReturnValue([]);
    mockVerify.mockReturnValue({ ok: false });
    mockSession.mockResolvedValue(null);
    mockCerts.mockResolvedValue({ participants: [], tools: [] });
});

describe('GET /api/kioskdisplay/certifications', () => {
    const certifierLevel = [{ toolId: 3, level: 'MAY_CERTIFY_OTHERS' }];

    it('admits a certifier in an active member household who holds no other role', async () => {
        mockSession.mockResolvedValue({ user: user({ toolStatuses: certifierLevel, isActiveOrgMember: true }) });
        expect((await GET(sessionReq())).status).toBe(200);
    });

    it('refuses a certifier whose household is not an active member, such as a REVOKED one', async () => {
        mockSession.mockResolvedValue({ user: user({ toolStatuses: certifierLevel, isActiveOrgMember: false }) });
        expect((await GET(sessionReq())).status).toBe(403);
        expect(mockCerts).not.toHaveBeenCalled();
    });

    it('refuses a plain member, including one certified to use a tool', async () => {
        mockSession.mockResolvedValue({ user: user({ toolStatuses: [{ toolId: 3, level: 'CERTIFIED' }] }) });
        expect((await GET(sessionReq())).status).toBe(403);
        expect(mockCerts).not.toHaveBeenCalled();
    });

    it.each([
        ['a keyholder', { isKeyholder: true }],
        ['a Board member', { isBoardMember: true }],
        ['a sysadmin', { isSysadmin: true }],
    ])('admits %s', async (_label, roles) => {
        mockSession.mockResolvedValue({ user: user(roles) });
        expect((await GET(sessionReq())).status).toBe(200);
    });

    it('admits a signed kiosk read', async () => {
        mockPubKeys.mockReturnValue(['key']);
        mockVerify.mockReturnValue({ ok: true });
        expect((await GET(kioskReq())).status).toBe(200);
    });

    it('returns 401 with no session and no kiosk signature', async () => {
        expect((await GET(sessionReq())).status).toBe(401);
    });
});
