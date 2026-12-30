/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import { getOrg } from '@/lib/components/host';
import { GET } from '../route';

jest.mock('@/lib/components/host', () => ({ getOrg: jest.fn().mockResolvedValue({ id: 'org-1', name: 'Example Makerspace' }) }));

const get = (claims: Record<string, boolean>) => {
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 5, ...claims }, expires: '2099-01-01' });
    return GET(new Request('http://localhost/api/settings/email/org-name') as never);
};

describe('GET /api/settings/email/org-name', () => {
    it('sends the Board the org registry name', async () => {
        const res = await get({ isBoardMember: true });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ org: { name: 'Example Makerspace' } });
    });

    it('refuses a member without reading the org', async () => {
        jest.mocked(getOrg).mockClear();
        expect((await get({})).status).toBe(403);
        expect(getOrg).not.toHaveBeenCalled();
    });
});
