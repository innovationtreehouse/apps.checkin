/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest as NextRequestType } from 'next/server';
import { GET } from '../route';
import { getLeadConflicts } from '@/lib/attendanceConflicts';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/attendanceConflicts', () => ({ getLeadConflicts: jest.fn() }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;
const mockConflicts = getLeadConflicts as jest.MockedFunction<typeof getLeadConflicts>;
const request = () => new NextRequest('http://localhost/api/my-programs/conflicts');

beforeEach(() => jest.clearAllMocks());

describe('GET /api/my-programs/conflicts gate', () => {
    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        const res = await GET(request(), { params: Promise.resolve({}) });
        expect(res.status).toBe(401);
        expect(mockConflicts).not.toHaveBeenCalled();
    });

    it("serves a signed-in caller their own conflicts under the conflicts envelope", async () => {
        mockSession.mockResolvedValue({ user: { id: 12 }, expires: '2099-01-01' });
        mockConflicts.mockResolvedValue([]);
        const res = await GET(request(), { params: Promise.resolve({}) });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ conflicts: [] });
        expect(mockConflicts).toHaveBeenCalledWith(12);
    });
});
