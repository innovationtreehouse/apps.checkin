/**
 * @jest-environment node
 */
import { CONTRACT_EXPIRATION_DAYS, unsignedRequestLines } from '@/lib/membership/signingExpiry';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { signingRequest: { findMany: jest.fn() } } }));
jest.mock('@/lib/appSettings', () => ({ resolveDisplayTimezone: jest.fn().mockResolvedValue('UTC') }));

const findRequests = jest.requireMock<{ default: { signingRequest: { findMany: jest.Mock } } }>('@/lib/prisma').default.signingRequest.findMany;
const DAY_MS = 24 * 60 * 60 * 1000;
const to = new Date('2026-12-19T08:00:00Z');
const from = new Date(to.getTime() - DAY_MS);

beforeEach(() => jest.clearAllMocks());

describe('unsignedRequestLines', () => {
    it('asks only for open, unsigned requests sent from the app whose expiry falls in the window', async () => {
        findRequests.mockResolvedValue([]);
        await expect(unsignedRequestLines({ from, to })).resolves.toEqual([]);
        expect(CONTRACT_EXPIRATION_DAYS).toBe(15);
        expect(findRequests.mock.calls[0][0].where).toEqual({
            zohoEnvelopeId: { not: null },
            zohoActionId: { not: null },
            contractSignedAt: null,
            archivedAt: null,
            zohoClaimedAt: { gt: new Date(from.getTime() - 15 * DAY_MS), lte: new Date(to.getTime() - 15 * DAY_MS) },
        });
    });

    it('gives one Board line per request, naming the addressee by name and id, the agreement and the day it was sent', async () => {
        findRequests.mockResolvedValue([
            { id: 7, document: 'MEMBERSHIP', zohoClaimedAt: new Date('2026-12-04T03:00:00Z'), claimedBy: { id: 42, name: 'Pat Example' } },
            { id: 8, document: 'KEY_VOLUNTEER', zohoClaimedAt: new Date('2026-12-04T05:00:00Z'), claimedBy: null },
        ]);
        await expect(unsignedRequestLines({ from, to })).resolves.toEqual([
            { text: 'Membership agreement request to Pat Example (person 42) sent Dec 4, 2026 has gone 15 days unsigned', board: true },
            { text: 'Key volunteer agreement request to signing request 8 sent Dec 4, 2026 has gone 15 days unsigned', board: true },
        ]);
        expect(findRequests.mock.calls[0][0].select.claimedBy).toEqual({ select: { id: true, name: true } });
    });
});
