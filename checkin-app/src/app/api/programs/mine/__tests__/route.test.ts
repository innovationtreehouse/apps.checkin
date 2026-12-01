/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest as NextRequestType } from 'next/server';
import { GET } from '../route';
import { activityMembers } from '@/lib/household/activityMembers';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/household/activityMembers', () => ({ activityMembers: jest.fn() }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;
const mockMembers = activityMembers as jest.MockedFunction<typeof activityMembers>;

beforeEach(() => jest.clearAllMocks());

describe('GET /api/programs/mine gate', () => {
    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        const res = await GET(new NextRequest('http://localhost/api/programs/mine'), { params: Promise.resolve({}) });
        expect(res.status).toBe(401);
        expect(mockMembers).not.toHaveBeenCalled();
    });
});
