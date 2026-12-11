/**
 * @jest-environment node
 */
import { getServerSession } from 'next-auth/next';
import type { NextRequest as NextRequestType } from 'next/server';
import prisma from '@/lib/prisma';
import { runsReservableBy } from '@/security/access-resolvers';
import { GET } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { program: { findMany: jest.fn() } } }));
jest.mock('@/security/access-resolvers', () => ({
    ...jest.requireActual('@/security/access-resolvers'),
    runsReservableBy: jest.fn(),
}));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const findMany = prisma.program.findMany as jest.Mock;
const reservable = runsReservableBy as jest.MockedFunction<typeof runsReservableBy>;

const get = () => GET(new NextRequest('http://localhost/api/programs/reservation-staffed'), { params: Promise.resolve({}) });

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 7 } });
    findMany.mockResolvedValue([]);
});

describe('GET /api/programs/reservation-staffed', () => {
    it('lists every run for the Board', async () => {
        reservable.mockResolvedValue('every');
        const res = await get();
        expect(res.status).toBe(200);
        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
    });

    it('lists only the runs a leader staffs', async () => {
        reservable.mockResolvedValue(new Set([3, 9]));
        findMany.mockResolvedValue([{ id: 3, name: 'Robotics', phase: 'UPCOMING', reservationsEnabled: true, confirmationDeadline: null }]);
        const res = await get();
        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [3, 9] } } }));
        expect(await res.json()).toEqual({ programs: [{ id: 3, name: 'Robotics', phase: 'UPCOMING', reservationsEnabled: true, confirmationDeadline: null }] });
    });

    it('returns each run\'s confirmation deadline as a date string', async () => {
        reservable.mockResolvedValue('every');
        findMany.mockResolvedValue([{ id: 4, name: 'Lego', phase: 'PLANNING', reservationsEnabled: true, confirmationDeadline: new Date('2027-01-15T00:00:00.000Z') }]);
        const res = await get();
        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ confirmationDeadline: true }) }));
        expect((await res.json()).programs[0].confirmationDeadline).toBe('2027-01-15T00:00:00.000Z');
    });

    it('returns an empty list to a member who staffs no run', async () => {
        reservable.mockResolvedValue(new Set());
        const res = await get();
        expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [] } } }));
        expect(await res.json()).toEqual({ programs: [] });
    });

    it('refuses an anonymous caller with 401', async () => {
        (getServerSession as jest.Mock).mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(401);
        expect(findMany).not.toHaveBeenCalled();
    });
});
