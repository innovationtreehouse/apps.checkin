/**
 * @jest-environment node
 */
/**
 * GET /api/household/emergency-contacts through handler(): a lead reads their
 * household's contacts in the shape the contacts card reads, and a caller who
 * is signed out or leads no household reads none.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { GET } from '../route';
import { leadHousehold } from '@/lib/household/leads';
import { listContacts } from '@/lib/emergencyContacts/service';
import { logBackendError } from '@/lib/logger';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/household/leads', () => ({ leadHousehold: jest.fn() }));
jest.mock('@/lib/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logBackendError: jest.fn(),
}));
jest.mock('@/lib/emergencyContacts/service', () => ({
    ...jest.requireActual('@/lib/emergencyContacts/service'),
    listContacts: jest.fn(),
}));

const mockSession = getServerSession as jest.Mock;
const HH = 7;

const contact = { id: 3, householdId: HH, name: 'Ana Ruiz', phone: '555-0101', email: 'ana@x.test', relationship: 'Aunt', priority: 1, conflictParticipantId: null };

function signIn(claims: Record<string, unknown>) {
    mockSession.mockResolvedValue({ user: { id: 5, isSysadmin: false, isBoardMember: false, householdId: HH, ...claims } });
}

const get = () => GET(new Request('http://localhost/api/household/emergency-contacts') as unknown as NextRequest);

beforeEach(() => {
    jest.clearAllMocks();
    (listContacts as jest.Mock).mockResolvedValue([contact]);
});

describe('GET /api/household/emergency-contacts', () => {
    it('gives a lead their household contacts with every field the card reads', async () => {
        signIn({ householdLead: true });
        (leadHousehold as jest.Mock).mockResolvedValue(HH);
        const res = await get();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            contacts: [{ id: 3, householdId: HH, name: 'Ana Ruiz', phone: '555-0101', email: 'ana@x.test', relationship: 'Aunt', priority: 1, invalid: false }],
        });
    });

    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        const res = await get();
        expect(res.status).toBe(401);
        expect(leadHousehold).not.toHaveBeenCalled();
        expect(listContacts).not.toHaveBeenCalled();
    });

    it('refuses a member who is not a lead with 403', async () => {
        signIn({ householdLead: false });
        (leadHousehold as jest.Mock).mockResolvedValue({ error: 'Only household leads can manage emergency contacts.', status: 403 });
        const res = await get();
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Only household leads can manage emergency contacts.' });
        expect(listContacts).not.toHaveBeenCalled();
    });

    it('records an unexpected failure in the error log and answers 500', async () => {
        signIn({ householdLead: true });
        (leadHousehold as jest.Mock).mockResolvedValue(HH);
        const failure = new Error('db down');
        (listContacts as jest.Mock).mockRejectedValue(failure);
        const res = await get();
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Internal Server Error' });
        expect(logBackendError).toHaveBeenCalledWith(failure, 'GET /api/household/emergency-contacts');
    });
});
