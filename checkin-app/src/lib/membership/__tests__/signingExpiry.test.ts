/**
 * @jest-environment node
 */
import { CONTRACT_EXPIRATION_DAYS, unsignedRequestLines } from '@/lib/membership/signingExpiry';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: { signingRequest: { findMany: jest.fn() }, cronRunLog: { findFirst: jest.fn() } } }));
jest.mock('@/lib/appSettings', () => ({ resolveDisplayTimezone: jest.fn().mockResolvedValue('UTC') }));

const db = jest.requireMock<{ default: { signingRequest: { findMany: jest.Mock }; cronRunLog: { findFirst: jest.Mock } } }>('@/lib/prisma').default;
const findRequests = db.signingRequest.findMany;
const findPreviousRun = db.cronRunLog.findFirst;
const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-19T08:00:00Z');
const daysBefore = (d: Date, n: number) => new Date(d.getTime() - n * DAY_MS);

beforeEach(() => {
    jest.clearAllMocks();
    findRequests.mockResolvedValue([]);
    findPreviousRun.mockResolvedValue(null);
});

describe('unsignedRequestLines', () => {
    it('asks only for open, unsigned requests sent from the app whose 15 days end since the last completed nightly run', async () => {
        const previousStart = daysBefore(now, 3);
        findPreviousRun.mockResolvedValue({ startedAt: previousStart });
        await expect(unsignedRequestLines(now)).resolves.toEqual([]);
        expect(CONTRACT_EXPIRATION_DAYS).toBe(15);
        expect(findPreviousRun.mock.calls[0][0].where).toEqual({ job: 'nightly', success: true, startedAt: { lt: now } });
        expect(findRequests.mock.calls[0][0].where).toEqual({
            zohoEnvelopeId: { not: null },
            zohoActionId: { not: null },
            contractSignedAt: null,
            archivedAt: null,
            zohoClaimedAt: { gt: daysBefore(previousStart, 15), lte: daysBefore(now, 15) },
        });
    });

    it('covers only the last 24 hours when no completed nightly run is recorded', async () => {
        await unsignedRequestLines(now);
        expect(findRequests.mock.calls[0][0].where.zohoClaimedAt).toEqual({ gt: daysBefore(now, 16), lte: daysBefore(now, 15) });
    });

    it('gives one Board line per request, naming the addressee by name and id, the agreement and the day it was sent', async () => {
        findRequests.mockResolvedValue([
            { id: 7, document: 'MEMBERSHIP', zohoClaimedAt: new Date('2026-12-04T03:00:00Z'), claimedBy: { id: 42, name: 'Pat Example' } },
            { id: 8, document: 'KEY_VOLUNTEER', zohoClaimedAt: new Date('2026-12-04T05:00:00Z'), claimedBy: null },
        ]);
        await expect(unsignedRequestLines(now)).resolves.toEqual([
            { text: 'Membership agreement request to Pat Example (person 42) sent Dec 4, 2026 has gone 15 days unsigned', board: true },
            { text: 'Key volunteer agreement request to signing request 8 sent Dec 4, 2026 has gone 15 days unsigned', board: true },
        ]);
        expect(findRequests.mock.calls[0][0].select.claimedBy).toEqual({ select: { id: true, name: true } });
    });
});
