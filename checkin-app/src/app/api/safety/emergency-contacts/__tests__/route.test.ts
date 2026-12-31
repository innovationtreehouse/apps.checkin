/**
 * @jest-environment node
 */
/**
 * GET /api/safety/emergency-contacts serves contact pii to the front desk, so the
 * query selects only the household, member and contact columns the sheet shows.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { logBackendError } from '@/lib/logger';
import { GET } from '../route';

const findMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { household: { findMany: (...a: unknown[]) => findMany(...a) } },
}));

jest.mock('@/lib/logger', () => ({ ...jest.requireActual('@/lib/logger'), logBackendError: jest.fn() }));

const mockSession = getServerSession as jest.Mock;
const req = () => new Request('http://localhost/api/safety/emergency-contacts') as unknown as NextRequest;

beforeEach(() => {
    mockSession.mockResolvedValue({ user: { id: 1, isKeyholder: true } });
    findMany.mockReset();
    findMany.mockResolvedValue([
        {
            id: 9,
            name: 'Doe',
            householdMembers: [
                { id: 2, name: 'Lead', email: 'lead@example.com', phone: '555', isHouseholdLead: true, visits: [{ id: 1 }] },
            ],
            emergencyContacts: [
                { id: 4, name: 'Aunt', phone: '556', email: null, relationship: 'aunt', conflictParticipantId: null },
            ],
        },
    ]);
});

it('selects only the household, member and contact columns the sheet shows', async () => {
    expect((await GET(req())).status).toBe(200);

    const args = findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty('include');
    const { select } = args;
    expect(Object.keys(select).sort()).toEqual(['emergencyContacts', 'householdMembers', 'id', 'name']);
    expect(Object.keys(select.householdMembers.select).sort()).toEqual(['email', 'id', 'isHouseholdLead', 'name', 'phone', 'visits']);
    expect(Object.keys(select.emergencyContacts.select).sort()).toEqual(['conflictParticipantId', 'email', 'id', 'name', 'phone', 'relationship']);
});

it('ships each household with the fields the sheet reads', async () => {
    const body = await (await GET(req())).json();

    expect(body.households[0]).toEqual({
        id: 9,
        name: 'Doe',
        emergencyContactName: 'Aunt',
        emergencyContactPhone: '556',
        emergencyContacts: [{ id: 4, name: 'Aunt', phone: '556', email: null, relationship: 'aunt', invalid: false }],
        isPresent: true,
        householdMembers: [{ id: 2, name: 'Lead', isPresent: true }],
        leads: [{ id: 2, name: 'Lead', phone: '555', email: 'lead@example.com' }],
    });
});

it('marks a contact who matches a household member as invalid, and gives the next one as the number to call', async () => {
    findMany.mockResolvedValue([{
        id: 9,
        name: 'Doe',
        householdMembers: [],
        emergencyContacts: [
            { id: 4, name: 'Joined Aunt', phone: '556', email: null, relationship: 'aunt', conflictParticipantId: 2 },
            { id: 5, name: 'Uncle', phone: '557', email: null, relationship: 'uncle', conflictParticipantId: null },
        ],
    }]);

    const { households: [household] } = await (await GET(req())).json();

    expect(household.emergencyContacts.map((c: { id: number; invalid: boolean }) => [c.id, c.invalid])).toEqual([[4, true], [5, false]]);
    expect(household).toMatchObject({ emergencyContactName: 'Uncle', emergencyContactPhone: '557' });
});

it('answers a failed read as an error, never as an empty sheet, and logs it', async () => {
    const failure = new Error('database went away');
    findMany.mockRejectedValue(failure);

    const res = await GET(req());

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal Server Error fetching emergency contacts.' });
    expect(logBackendError).toHaveBeenCalledWith(failure, 'GET /api/safety/emergency-contacts');
});

describe('GET /api/safety/emergency-contacts gate', () => {
    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        expect((await GET(req())).status).toBe(401);
        expect(findMany).not.toHaveBeenCalled();
    });

    it('refuses a caller who is neither sysadmin, board nor keyholder with 403', async () => {
        mockSession.mockResolvedValue({ user: { id: 9, isOperations: true } });
        expect((await GET(req())).status).toBe(403);
        expect(findMany).not.toHaveBeenCalled();
    });
});
