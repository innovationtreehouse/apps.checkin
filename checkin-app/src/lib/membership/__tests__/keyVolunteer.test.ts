/**
 * @jest-environment node
 *
 * The Key Volunteer Agreement's self-service signing when something is missing or
 * Zoho or S3 fails. The provider, S3 and the database are mocked.
 */
import prisma from '@/lib/prisma';
import { getKeyVolunteerSelfStatus, recallSigningRequests, startKeyVolunteerSigning } from '@/lib/membership/keyVolunteer';
import { currentAgreementFileInPlace } from '@/lib/membership/contract/agreementDocument';
import { signingMockActive } from '@/lib/membership/contract/signingTarget';
import { zohoSign } from '@/lib/membership/contract/zohoProvider';
import { signingUrlForProcess } from '@/lib/membership/external';
import { findOpenKva } from '@/lib/membership/keyVolunteerProcess';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { person: { findUnique: jest.fn() } } }));
jest.mock('@/lib/membership/contract/zohoProvider', () => ({ zohoSign: { getAccessToken: jest.fn(), recallRequest: jest.fn() } }));
jest.mock('@/lib/membership/contract/signingTarget', () => ({ signingMockActive: jest.fn() }));
jest.mock('@/lib/membership/contract/agreementDocument', () => ({ ...jest.requireActual('@/lib/membership/contract/agreementDocument'), currentAgreementFileInPlace: jest.fn() }));
jest.mock('@/lib/membership/external', () => ({ ...jest.requireActual('@/lib/membership/external'), signingUrlForProcess: jest.fn() }));
jest.mock('@/lib/membership/keyVolunteerProcess', () => ({ ...jest.requireActual('@/lib/membership/keyVolunteerProcess'), findOpenKva: jest.fn() }));

type Kva = Awaited<ReturnType<typeof findOpenKva>>;
const OPEN = { id: 40, agreementVersion: 2, zohoEnvelopeId: null } as Kva;
const SIGNER = { id: 7, email: 'kv@example.com', name: 'Key Volunteer' };

let restoreConsole: () => void;
beforeEach(() => {
    const spies = [jest.spyOn(console, 'error').mockImplementation(() => {}), jest.spyOn(console, 'warn').mockImplementation(() => {})];
    restoreConsole = () => spies.forEach((s) => s.mockRestore());
    jest.mocked(findOpenKva).mockResolvedValue(OPEN);
    jest.mocked(prisma.person.findUnique).mockResolvedValue(SIGNER as Awaited<ReturnType<typeof prisma.person.findUnique>>);
    jest.mocked(signingMockActive).mockResolvedValue(false);
    jest.mocked(zohoSign.getAccessToken).mockReset().mockResolvedValue('token');
    jest.mocked(zohoSign.recallRequest).mockReset().mockResolvedValue(undefined);
    jest.mocked(signingUrlForProcess).mockReset().mockResolvedValue('https://sign.example.com/1');
});
afterEach(() => restoreConsole());

describe('getKeyVolunteerSelfStatus', () => {
    it('still reports the owed signature, as not signable yet, when the file check fails', async () => {
        jest.mocked(currentAgreementFileInPlace).mockRejectedValue(new Error('AccessDenied'));
        await expect(getKeyVolunteerSelfStatus(7)).resolves.toEqual({
            personId: 7, owesSignature: true, agreementVersion: 2, requestStarted: false, documentConfigured: false,
        });
    });
});

describe('startKeyVolunteerSigning', () => {
    it("signs the caller's own open agreement", async () => {
        await expect(startKeyVolunteerSigning(7)).resolves.toEqual({ personId: 7, signUrl: 'https://sign.example.com/1' });
        expect(findOpenKva).toHaveBeenLastCalledWith(prisma, 7);
        expect(signingUrlForProcess).toHaveBeenCalledWith(OPEN, SIGNER, expect.objectContaining({ agreement: 'KEY_VOLUNTEER' }));
    });

    it('refuses a caller with nothing to sign, and one with no account, creating no request', async () => {
        jest.mocked(findOpenKva).mockResolvedValue(null);
        await expect(startKeyVolunteerSigning(7)).rejects.toMatchObject({ code: 'wrong_phase' });
        jest.mocked(prisma.person.findUnique).mockResolvedValue(null);
        await expect(startKeyVolunteerSigning(7)).rejects.toMatchObject({ code: 'not_found' });
        expect(signingUrlForProcess).not.toHaveBeenCalled();
    });
});

describe('recallSigningRequests', () => {
    it('recalls the rest when one recall fails', async () => {
        jest.mocked(zohoSign.recallRequest).mockRejectedValueOnce(new Error('already recalled'));
        await expect(recallSigningRequests(['req-1', 'req-2'])).resolves.toBeUndefined();
        expect(jest.mocked(zohoSign.recallRequest).mock.calls).toEqual([['token', 'req-1'], ['token', 'req-2']]);
    });

    it('does not fail the committed change it follows when Zoho gives no token', async () => {
        jest.mocked(zohoSign.getAccessToken).mockRejectedValue(new Error('Zoho is down'));
        await expect(recallSigningRequests(['req-1'])).resolves.toBeUndefined();
        expect(zohoSign.recallRequest).not.toHaveBeenCalled();
    });
});
