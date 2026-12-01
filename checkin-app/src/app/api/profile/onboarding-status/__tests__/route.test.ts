/**
 * @jest-environment node
 */
/**
 * GET /api/profile/onboarding-status through handler(): the caller reads their
 * own status in the shape the onboarding gate reads, and a signed-out caller
 * reads nothing.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { GET } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const findUniqueMock = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { person: { findUnique: (...args: unknown[]) => findUniqueMock(...args) } },
}));
jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn().mockResolvedValue(new Date('2026-11-30')) }));

const mockSession = getServerSession as jest.Mock;
const SELF = 5;

const get = () => GET(new Request('http://localhost/api/profile/onboarding-status') as unknown as NextRequest);

beforeEach(() => jest.clearAllMocks());

describe('GET /api/profile/onboarding-status', () => {
    it('gives a lead their own status with every field the onboarding gate reads', async () => {
        mockSession.mockResolvedValue({ user: { id: SELF, householdId: 7, householdLead: true } });
        findUniqueMock.mockResolvedValue({
            id: SELF,
            phone: null,
            dateOfBirth: new Date('1980-01-01'),
            isHouseholdLead: true,
            household: { emergencyContacts: [] },
        });
        const res = await get();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            personId: SELF,
            phone: '',
            needsPhone: true,
            isLead: true,
            needsEmergencyContact: true,
            emergencyContactName: '',
            emergencyContactPhone: '',
        });
    });

    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(401);
        expect(findUniqueMock).not.toHaveBeenCalled();
    });

    it('answers 404 when the caller has no person record', async () => {
        mockSession.mockResolvedValue({ user: { id: SELF } });
        findUniqueMock.mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Participant not found' });
    });
});
