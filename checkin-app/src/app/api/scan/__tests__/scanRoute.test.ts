/**
 * @jest-environment node
 */
import { POST } from '../route';
import { authenticateRequest } from '@/lib/auth';
import prisma from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { processCheckin, processCheckout } from '@/lib/attendance/scan';
import { processCloseRequest, executePendingCloses } from '@/lib/attendance/close';
import { notifyScanOutcome } from '@/lib/attendance/scanNotify';
import { KIOSK_DEBOUNCE_PROTOCOL_VERSION, SCAN_PROTOCOL_VERSION } from '@/lib/scanProtocol';
import { recordKioskProtocolSeen } from '@/lib/kioskProtocolSeen';
import { specTrace, startSpecTrace } from '@/lib/specTrace';
import { processVisitCheckout } from '@/lib/attendanceTransitions';
import { LATE_CLOSE_SKEW_MS } from '@/lib/visitTimes';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('@/lib/auth', () => ({
    authenticateRequest: jest.fn(),
}));

jest.mock('@/lib/prisma', () => {
    const mock = {
        person: {
            findUnique: jest.fn(),
            count: jest.fn().mockResolvedValue(1),
        },
        personMerge: {
            findUnique: jest.fn().mockResolvedValue(null),
        },
        household: {
            count: jest.fn().mockResolvedValue(1),
        },
        facilityClose: {
            findFirst: jest.fn().mockResolvedValue(null),
            count: jest.fn().mockResolvedValue(0),
            create: jest.fn(),
        },
        rawBadgeLog: {
            create: jest.fn(),
            findFirst: jest.fn(),
            findUnique: jest.fn(),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        visit: {
            findFirst: jest.fn(),
            findMany: jest.fn().mockResolvedValue([]),
            aggregate: jest.fn(),
            count: jest.fn().mockResolvedValue(0),
        },
        auditLog: {
            create: jest.fn().mockResolvedValue({}),
        },
        systemMetricLog: {
            create: jest.fn().mockResolvedValue({}),
        },
        presenceEvent: {
            create: jest.fn().mockResolvedValue({ id: 1 }),
            update: jest.fn().mockResolvedValue({}),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        // The route runs steps 4–6 inside a $transaction under a per-participant
        // advisory lock; the callback receives a tx client. For unit tests the
        // tx client is just this same mock, and the lock query is a no-op.
        $executeRaw: jest.fn().mockResolvedValue(1),
        $transaction: jest.fn(),
    };
    mock.$transaction.mockImplementation((cb: (tx: typeof mock) => unknown) => cb(mock));
    return mock;
});

jest.mock('@/lib/kioskProtocolSeen', () => ({
    recordKioskProtocolSeen: jest.fn().mockResolvedValue(undefined),
}));

// The real recorder, spied: it writes only once a test starts a sink.
jest.mock('@/lib/specTrace', () => {
    const actual = jest.requireActual('@/lib/specTrace');
    return { ...actual, specTrace: jest.fn(actual.specTrace) };
});

jest.mock('@/lib/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logBackendError: jest.fn(),
}));

jest.mock('@/lib/attendance/scan', () => ({
    processCheckin: jest.fn(),
    processCheckout: jest.fn(),
    recordReplayedShortDeparture: jest.fn().mockResolvedValue(undefined),
    SUPERVISION_CONFIRM_MS: 15_000,
    SUPERVISION_CONFIRM_DEADFRONT_MS: 1_000,
}));
jest.mock('@/lib/attendance/close', () => ({
    processCloseRequest: jest.fn(),
    executePendingCloses: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/attendanceTransitions', () => ({
    processVisitCheckout: jest.fn(),
}));
jest.mock('@/lib/attendance/scanNotify', () => ({
    notifyScanOutcome: jest.fn().mockResolvedValue(undefined),
}));

// What the mocked scan services report.
const checkedIn = { kind: 'checkin', person: { id: 1 }, visit: { id: 9 }, supervisionShort: false, departedAtClose: false };
const checkedOut = (closed = false) => ({ kind: 'checkout', person: { id: 1 }, visit: { id: 9 }, closed });

describe('POST /api/scan', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe.each([
        ['a Board member', { isBoardMember: true }],
        ['a sysadmin', { isSysadmin: true }],
    ])('%s signed in on the website, with no kiosk signature', (_who, role) => {
        it.each([
            ['check someone in', { intent: 'IN' }],
            ['check someone out', { intent: 'OUT' }],
            ['close the building', { intent: 'OUT', close: 'confirmed' }],
        ])('cannot %s, and nothing is written', async (_action, body) => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'session', user: { id: 1, isKeyholder: true, ...role } });
            const req = new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({ participantId: 1, clientEventId: 'evt-web', ...body }),
            }) as unknown as import('next/server').NextRequest;

            const res = await POST(req);

            expect(res.status).toBe(403);
            expect((await res.json()).error).toBe('Check in at the kiosk.');
            expect(prisma.person.findUnique).not.toHaveBeenCalled();
            expect(prisma.$transaction).not.toHaveBeenCalled();
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
            expect(prisma.presenceEvent.create).not.toHaveBeenCalled();
            expect(processCheckin).not.toHaveBeenCalled();
            expect(processCheckout).not.toHaveBeenCalled();
            expect(processCloseRequest).not.toHaveBeenCalled();
            expect(executePendingCloses).not.toHaveBeenCalled();
        });
    });

    it('should return 400 if the payload is not valid JSON', async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body: 'not-json'
        }) as unknown as import('next/server').NextRequest;

        const res = await POST(req);
        expect(res.status).toBe(400);

        const json = await res.json();
        expect(json.error).toBe('Invalid JSON payload.');
    });

    it('should return 400 if no badge id is sent', async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ other: 'data' })
        }) as unknown as import('next/server').NextRequest;

        const res = await POST(req);
        expect(res.status).toBe(400);

        const json = await res.json();
        expect(json.error).toBe('A valid numeric personId is required.');
    });

    it.each(['null', '5', '[]'])('400s a JSON %s body as having no badge id', async (body) => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body,
        }) as unknown as import('next/server').NextRequest;

        const res = await POST(req);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('A valid numeric personId is required.');
    });

    it('should return 400 if participantId is not a number', async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId: '123' })
        }) as unknown as import('next/server').NextRequest;

        const res = await POST(req);
        expect(res.status).toBe(400);

        const json = await res.json();
        expect(json.error).toBe('A valid numeric personId is required.');
    });
    // An id past Postgres int4 makes the lookup throw (a 500 the kiosk retries
    // forever at its queue head); a 400 dead-letters it instead.
    it.each([2147483648, 1.5, 0, -1])('400s participantId %p without touching the DB', async (participantId) => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId })
        }) as unknown as import('next/server').NextRequest;

        const res = await POST(req);
        expect(res.status).toBe(400);
        expect(prisma.person.findUnique).not.toHaveBeenCalled();
    });

    // Kiosks send participantId until the client switches to personId.
    describe('the badge id field', () => {
        const scan = (body: Record<string, unknown>) => POST(new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify(body),
        }) as unknown as import('next/server').NextRequest);

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 7 });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);
        });

        it.each([
            ['personId alone', { personId: 7 }],
            ['participantId alone', { participantId: 7 }],
            ['both, equal', { personId: 7, participantId: 7 }],
        ])('scans with %s', async (_label, body) => {
            const res = await scan(body);
            expect(res.status).toBe(200);
            expect(prisma.person.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7 } }));
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({ data: { personId: 7, location: 'Main Entrance' } });
        });

        it('400s when personId and participantId disagree, without touching the DB', async () => {
            const res = await scan({ personId: 7, participantId: 8 });
            expect(res.status).toBe(400);
            expect((await res.json()).error).toBe('personId and participantId disagree.');
            expect(prisma.person.findUnique).not.toHaveBeenCalled();
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        it('parks a replay whose ids disagree instead of refusing it', async () => {
            const res = await scan({
                personId: 7, participantId: 8, replay: true,
                clientEventId: 'evt-conflict', scannedAt: new Date().toISOString(),
            });
            expect(res.status).toBe(200);
            expect(prisma.person.findUnique).not.toHaveBeenCalled();
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ personId: null, scannedValue: '7', reviewReason: 'client_dead:unresolvable' }),
            });
        });
    });

    describe('check-in/out notifications', () => {
        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({ _max: { arrivedAt: null, departedAt: null } });
        });

        it('sends after the transaction commits, stamped with the replay scan time', async () => {
            const order: string[] = [];
            (prisma.$transaction as jest.Mock).mockImplementationOnce(async (cb: (tx: typeof prisma) => unknown) => {
                const r = await cb(prisma);
                order.push('commit');
                return r;
            });
            (notifyScanOutcome as jest.Mock).mockImplementationOnce(async () => { order.push('notify'); });
            const checkin = checkedIn;
            (processCheckin as jest.Mock).mockResolvedValue(checkin);

            const scannedAt = new Date(Date.now() - 60_000).toISOString();
            await POST(new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({ participantId: 1, clientEventId: 'evt-n', scannedAt, replay: true })
            }) as unknown as import('next/server').NextRequest);

            expect(order).toEqual(['commit', 'notify']);
            expect(notifyScanOutcome).toHaveBeenCalledWith(checkin, new Date(scannedAt));
        });

        it('sends nothing when the transaction rolls back', async () => {
            const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
            (prisma.$transaction as jest.Mock).mockImplementationOnce(async (cb: (tx: typeof prisma) => unknown) => {
                await cb(prisma);
                throw new Error('Transaction already closed: timeout');
            });
            (processCheckin as jest.Mock).mockResolvedValue(
                checkedIn
            );

            const res = await POST(new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({ participantId: 1 })
            }) as unknown as import('next/server').NextRequest);

            expect(res.status).toBe(500);
            expect(notifyScanOutcome).not.toHaveBeenCalled();
            expect(consoleError).toHaveBeenCalled();
            consoleError.mockRestore();
        });
    });

    // A merge deletes the merged-away Person row, so `findUnique` misses on an old
    // badge and only the PersonMerge archive can forward it to the survivor.
    describe('resolving a badge whose Person row no longer exists', () => {
        const scanReq = (participantId: number) => new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId }),
        }) as unknown as import('next/server').NextRequest;

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);
        });

        it('follows the PersonMerge archive to the survivor and scans as them', async () => {
            const survivor = { id: 99 };
            (prisma.person.findUnique as jest.Mock).mockImplementation(({ where }: { where: { id: number } }) =>
                Promise.resolve(where.id === 99 ? survivor : null));
            (prisma.personMerge.findUnique as jest.Mock).mockImplementation(({ where }: { where: { fromId: number } }) =>
                Promise.resolve(where.fromId === 1 ? { toId: 99 } : null));

            const res = await POST(scanReq(1));
            expect(res.status).toBe(200);

            expect(processCheckin).toHaveBeenCalledWith(survivor, expect.any(Date), expect.anything(), undefined);
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({ data: { personId: 99, location: 'Main Entrance' } });
            expect(logger.info).toHaveBeenCalledWith('Scan forwarded from merged record', {
                badgeId: 1, survivorId: 99, hops: 1,
            });
        });

        it('404s an id that is in neither table', async () => {
            (prisma.person.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.personMerge.findUnique as jest.Mock).mockResolvedValue(null);

            const res = await POST(scanReq(1));
            expect(res.status).toBe(404);
            expect((await res.json()).error).toContain('not found');
        });

        it('404s a member of an archived household exactly as an unknown badge', async () => {
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1, householdId: 3 });
            (prisma.household.count as jest.Mock).mockResolvedValueOnce(0);

            const res = await POST(scanReq(1));
            expect(res.status).toBe(404);
            expect((await res.json()).error).toBe('Person 1 not found.');
            expect(prisma.household.count).toHaveBeenCalledWith({ where: { id: 3, archivedAt: null } });
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        // An archived merge that leads nowhere is a different fault from an unknown
        // badge: the record existed, so reissuing is the action, not "who is this".
        it('409s when a hop lands on an id in neither table', async () => {
            (prisma.person.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.personMerge.findUnique as jest.Mock).mockImplementation(({ where }: { where: { fromId: number } }) =>
                Promise.resolve(where.fromId === 1 ? { toId: 42 } : null));

            const res = await POST(scanReq(1));
            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain('42');
        });
    });

    it('does not walk the chain at all for an already-live participant', async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId: 1 })
        }) as unknown as import('next/server').NextRequest;

        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
        (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
        (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
        (processCheckin as jest.Mock).mockResolvedValue(checkedIn);

        const res = await POST(req);
        expect(res.status).toBe(200);

        expect(prisma.person.findUnique).toHaveBeenCalledTimes(1);
        expect(logger.info).not.toHaveBeenCalled();
    });

    it('an acknowledgement carries a null lastNightlyCloseAt before any nightly close', async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId: 1, clientEventId: 'evt-seen' }),
        }) as unknown as import('next/server').NextRequest;
        const json = await (await POST(req)).json();
        expect(json.type).toBe('duplicate_ignored');
        expect(json.lastNightlyCloseAt).toBeNull();
        (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
    });

    it('should silently ignore repeated scans within 3 seconds', async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        const req = new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId: 1 })
        }) as unknown as import('next/server').NextRequest;

        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
        (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue({ timestamp: new Date(Date.now() - 1000) });

        const res = await POST(req);
        expect(res.status).toBe(200);

        const json = await res.json();
        expect(json.type).toBe('ignored_debounce');
        expect(json.message).toBe('Scan ignored due to debounce.');
    });

    // A current kiosk filters repeat reads at the reader; the server keeps the
    // 3 s debounce only for callers that don't (older kiosks, the web).
    describe('repeat-read debounce by protocol', () => {
        function kioskReplay(overrides: Record<string, unknown> = {}) {
            return new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({
                    participantId: 1, clientEventId: 'evt-r', scannedAt: new Date(Date.now() - 60_000).toISOString(),
                    replay: true, protocolVersion: KIOSK_DEBOUNCE_PROTOCOL_VERSION, ...overrides,
                })
            }) as unknown as import('next/server').NextRequest;
        }

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            // A row from a scan under a second ago, by server time.
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue({ timestamp: new Date(Date.now() - 500) });
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({ _max: { arrivedAt: null, departedAt: null } });
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);
        });

        it('applies a current kiosk replay within 3 s of a prior row instead of dropping it', async () => {
            const res = await POST(kioskReplay());

            expect((await res.json()).type).toBe('checkin');
            expect(processCheckin).toHaveBeenCalled();
        });

        it('still debounces an older-protocol kiosk', async () => {
            const res = await POST(kioskReplay({ protocolVersion: KIOSK_DEBOUNCE_PROTOCOL_VERSION - 1 }));

            expect((await res.json()).type).toBe('ignored_debounce');
            expect(processCheckin).not.toHaveBeenCalled();
        });

        it('still ignores the same clientEventId sent twice', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 5, clientEventId: 'evt-r' });

            const res = await POST(kioskReplay());

            expect((await res.json()).type).toBe('duplicate_ignored');
            expect(processCheckin).not.toHaveBeenCalled();
        });
    });

    // Replayed-scan idempotency. `replay: true` marks a redelivery; the try-first rule puts
    // clientEventId on the live attempt too, so the id alone never implies a replay.
    describe('replayed scans (clientEventId/scannedAt)', () => {
        function replayReq(overrides: Record<string, unknown> = {}) {
            return new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({ participantId: 1, clientEventId: 'evt-1', scannedAt: new Date().toISOString(), replay: true, ...overrides })
            }) as unknown as import('next/server').NextRequest;
        }

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
        });

        it('acks a redelivered clientEventId as duplicate_ignored without re-toggling', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 5, clientEventId: 'evt-1' });

            const res = await POST(replayReq());
            expect(res.status).toBe(200);
            const json = await res.json();
            expect(json.type).toBe('duplicate_ignored');
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
            expect(processCheckin).not.toHaveBeenCalled();
        });

        it('dedups on clientEventId regardless of the replay flag (try-first contract)', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 5, clientEventId: 'evt-1' });

            const res = await POST(replayReq({ replay: undefined }));
            expect((await res.json()).type).toBe('duplicate_ignored');
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        it('rejects a non-boolean replay flag rather than guessing its truthiness', async () => {
            const res = await POST(replayReq({ replay: 'true' }));
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain('replay');
        });

        // A refused replay would block the head of the kiosk's queue: one the
        // server cannot apply parks as a dead letter instead, never toggling.
        it.each([
            ['without a clientEventId', { clientEventId: undefined }],
            ['with an unknown intent', { intent: 'SIDEWAYS' }],
            ['with a malformed protocolVersion', { protocolVersion: '2' }],
        ])('parks a replay %s as client_dead:400 instead of refusing it', async (_label, overrides) => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            const res = await POST(replayReq(overrides));
            expect(res.status).toBe(200);
            expect((await res.json()).type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ personId: 1, reviewReason: 'client_dead:400' }),
            });
            expect(processCheckin).not.toHaveBeenCalled();
            expect(processCheckout).not.toHaveBeenCalled();
        });

        it.each([
            ['without a scannedAt', { scannedAt: undefined }],
            ['with an unparseable scannedAt', { scannedAt: 'not-a-date' }],
            ['with a scannedAt on a day the calendar lacks', { scannedAt: '2026-02-31T10:00:00Z' }],
        ])('parks a replay %s as having no scan time, its server-now time marked suspect', async (_label, overrides) => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            const res = await POST(replayReq({ intent: 'OUT', ...overrides }));
            expect((await res.json()).type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ personId: 1, reviewReason: 'client_dead:no_scan_time' }),
            });
            expect(prisma.presenceEvent.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ direction: 'OUT', clockSuspect: true }),
            });
            expect(processCheckout).not.toHaveBeenCalled();
        });

        it('treats a replay whose scan-time uncertainty is implausibly wide as a suspect clock, without a close lookup', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            const res = await POST(replayReq({ protocolVersion: SCAN_PROTOCOL_VERSION, scanTimeUncertaintyMs: 1e16 }));
            expect(res.status).toBe(200);
            expect((await res.json()).type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ personId: 1, reviewReason: 'clock_suspect' }),
            });
        });

        it('keys a replay parked for having no clientEventId by its body, so a resend dedups', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            const body = { clientEventId: undefined, scannedAt: '2026-11-01T10:00:00.000Z', intent: 'IN' };

            await POST(replayReq(body));
            const key = (prisma.rawBadgeLog.create as jest.Mock).mock.calls[0][0].data.clientEventId;
            expect(key).toMatch(/^body:[0-9a-f]{64}$/);

            jest.clearAllMocks();
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 5, clientEventId: key });
            const res = await POST(replayReq(body));
            expect((await res.json()).type).toBe('duplicate_ignored');
            expect(prisma.rawBadgeLog.findUnique).toHaveBeenCalledWith({ where: { clientEventId: key } });
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        it.each([
            ['a parked replay', 'dead', { clientEventId: undefined }],
            ['a dead-lettered scan', 'dead', { replay: undefined, dead: true }],
            ['a replay', 'replay', {}],
        ])('traces %s in the %s slot', async (_label, slot, overrides) => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({ _max: { arrivedAt: null, departedAt: null } });
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);
            await POST(replayReq(overrides));
            expect(specTrace).toHaveBeenCalledWith('ScanRequest', expect.objectContaining({ slot }));
        });

        it.each([
            ['an over-int4 id', { participantId: 99999999999 }],
            ['an id that matches no one', { participantId: 424242 }],
        ])('parks a replay of %s as unresolvable instead of refusing it', async (_label, overrides) => {
            (prisma.person.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.personMerge.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            const res = await POST(replayReq(overrides));
            expect(res.status).toBe(200);
            expect((await res.json()).type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ personId: null, clientEventId: 'evt-1', reviewReason: 'client_dead:unresolvable' }),
            });
        });

        it('toggles a fresh replay using scannedAt as the visit time', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({ _max: { arrivedAt: null, departedAt: null } });
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);

            const scannedAt = new Date(Date.now() - 60_000).toISOString();
            const res = await POST(replayReq({ scannedAt }));
            expect(res.status).toBe(200);

            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: { personId: 1, location: 'Main Entrance', clientEventId: 'evt-1', timestamp: new Date(scannedAt) },
            });
            expect(processCheckin).toHaveBeenCalledWith({ id: 1 }, expect.any(Date), expect.anything(), new Date(scannedAt));
        });

        it('parks a replay older than the freshness window instead of toggling', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);

            const scannedAt = new Date(Date.now() - 20 * 60_000).toISOString(); // 20 min ago > 10 min W
            const res = await POST(replayReq({ scannedAt }));
            expect(res.status).toBe(200);
            const json = await res.json();
            expect(json.type).toBe('parked');

            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: { personId: 1, location: 'Main Entrance', clientEventId: 'evt-1', timestamp: new Date(scannedAt), reviewReason: 'stale_replay' },
            });
            expect(prisma.visit.findFirst).not.toHaveBeenCalled();
            expect(processCheckin).not.toHaveBeenCalled();
            expect(processCheckout).not.toHaveBeenCalled();
        });

        it('parks a fresh replay whose scannedAt is older than newer visit activity (out-of-order guard)', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            const scannedAt = new Date(Date.now() - 5 * 60_000); // within W
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({
                _max: {
                    arrivedAt: new Date(Date.now() - 2 * 60_000),
                    departedAt: new Date(Date.now() - 60_000), // newer than scannedAt
                },
            });

            const res = await POST(replayReq({ scannedAt: scannedAt.toISOString() }));
            expect(res.status).toBe(200);
            const json = await res.json();
            expect(json.type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith(
                expect.objectContaining({ data: expect.objectContaining({ reviewReason: 'out_of_order' }) })
            );
            expect(processCheckin).not.toHaveBeenCalled();
            expect(processCheckout).not.toHaveBeenCalled();
        });

        it('a same-body legacy scan (no clientEventId) is unaffected — no dedup pre-read, no park branch', async () => {
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);

            const res = await POST(replayReq({ clientEventId: undefined, scannedAt: undefined, replay: undefined }));
            expect(res.status).toBe(200);

            expect(prisma.rawBadgeLog.findUnique).not.toHaveBeenCalled();
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({ data: { personId: 1, location: 'Main Entrance' } });
        });

        it('an empty-string clientEventId normalizes to null and is treated as a live scan, not a replay', async () => {
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);

            const res = await POST(replayReq({ clientEventId: '', replay: undefined }));
            expect(res.status).toBe(200);

            expect(prisma.rawBadgeLog.findUnique).not.toHaveBeenCalled();
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({ data: { personId: 1, location: 'Main Entrance' } });
        });
    });

    // Server-side DLQ ingest. A terminally-failed outbox
    // row rides the same endpoint with `dead: true` instead of `replay: true`;
    // it only ever parks, sharing replay's clientEventId/scannedAt identity so
    // a re-sent dead row dedups on the same pre-read/P2002 path.
    describe('dead-lettered scan ingest', () => {
        function deadReq(overrides: Record<string, unknown> = {}) {
            return new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({ participantId: 1, clientEventId: 'evt-dead', scannedAt: new Date().toISOString(), dead: true, deadStatus: 404, ...overrides })
            }) as unknown as import('next/server').NextRequest;
        }

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
        });

        // A corrupt read can never resolve to a person; it must still land in the
        // review queue (and 200, so the kiosk stops retrying it).
        it.each([
            ['an over-int4 id', 99999999999, '99999999999'],
            ['a non-numeric value', '12a', '12a'],
        ])('parks %s with no person, keeping the raw value', async (_label, participantId, scannedValue) => {
            const scannedAt = new Date(Date.now() - 60_000).toISOString();
            const res = await POST(deadReq({ participantId, scannedAt }));
            expect(res.status).toBe(200);
            expect((await res.json()).type).toBe('parked');
            expect(prisma.person.findUnique).not.toHaveBeenCalled();
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: {
                    personId: null,
                    scannedValue,
                    location: 'Main Entrance',
                    clientEventId: 'evt-dead',
                    timestamp: new Date(scannedAt),
                    reviewReason: 'client_dead:unresolvable',
                },
            });
            expect(processCheckin).not.toHaveBeenCalled();
        });

        it('parks a dead-lettered id that matches no one instead of 404ing forever', async () => {
            (prisma.person.findUnique as jest.Mock).mockResolvedValue(null);
            const res = await POST(deadReq({ participantId: 424242 }));
            expect(res.status).toBe(200);
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ personId: null, scannedValue: '424242', reviewReason: 'client_dead:unresolvable' }),
            });
        });

        it('acks a redelivered unresolvable row as already recorded', async () => {
            (prisma.rawBadgeLog.create as jest.Mock).mockRejectedValueOnce(
                Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['clientEventId'] } })
            );
            const res = await POST(deadReq({ participantId: 99999999999 }));
            expect(res.status).toBe(200);
            expect((await res.json()).type).toBe('duplicate_ignored');
        });

        it('still 400s a corrupt id on a live scan -- only the dead-letter path parks it', async () => {
            const res = await POST(deadReq({ participantId: 99999999999, dead: undefined }));
            expect(res.status).toBe(400);
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        it('parks a dead-lettered event with a client_dead:<status> reviewReason and never toggles a visit', async () => {
            const scannedAt = new Date(Date.now() - 60_000).toISOString();
            const res = await POST(deadReq({ scannedAt }));
            expect(res.status).toBe(200);
            expect((await res.json()).type).toBe('parked');

            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: { personId: 1, location: 'Main Entrance', clientEventId: 'evt-dead', timestamp: new Date(scannedAt), reviewReason: 'client_dead:404' },
            });
            expect(prisma.visit.findFirst).not.toHaveBeenCalled();
            expect(processCheckin).not.toHaveBeenCalled();
            expect(processCheckout).not.toHaveBeenCalled();
        });

        it('falls back to client_dead:unknown when deadStatus is missing or non-numeric', async () => {
            const res = await POST(deadReq({ deadStatus: undefined }));
            expect((await res.json()).type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith(
                expect.objectContaining({ data: expect.objectContaining({ reviewReason: 'client_dead:unknown' }) })
            );
        });

        it('rejects dead:true together with replay:true', async () => {
            const res = await POST(deadReq({ replay: true }));
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain('exclusive');
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        it('rejects a non-boolean dead flag', async () => {
            const res = await POST(deadReq({ dead: 'yes' }));
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain('dead');
        });

        it('rejects dead:true without a clientEventId', async () => {
            const res = await POST(deadReq({ clientEventId: undefined }));
            expect(res.status).toBe(400);
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        it('rejects dead:true without a scannedAt', async () => {
            const res = await POST(deadReq({ scannedAt: undefined }));
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain('scannedAt');
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        it('is not swallowed by the 3s debounce -- the touch must never be silently dropped', async () => {
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue({ timestamp: new Date() }); // would otherwise debounce
            const res = await POST(deadReq());
            expect((await res.json()).type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalled();
        });

        it('re-sending an already-recorded dead row dedups instead of double-parking', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 9, clientEventId: 'evt-dead' });
            const res = await POST(deadReq());
            expect((await res.json()).type).toBe('duplicate_ignored');
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });

        // The pre-read keys only on clientEventId, not on which flag sent it --
        // a dead-lettered resend of an id already recorded via a normal replay
        // (or a live scan) dedups exactly the same way.
        it('dedups a dead row whose clientEventId already exists from a normal replay', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 9, clientEventId: 'evt-dead', reviewReason: null });
            const res = await POST(deadReq());
            expect((await res.json()).type).toBe('duplicate_ignored');
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });
    });

    // The live kiosk scan carries clientEventId but no replay flag: it must
    // dedup, and otherwise behave exactly like a live scan without one.
    describe('live scans carrying a clientEventId (no replay flag)', () => {
        function liveReq(overrides: Record<string, unknown> = {}) {
            return new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({ participantId: 1, clientEventId: 'evt-live', scannedAt: new Date().toISOString(), ...overrides })
            }) as unknown as import('next/server').NextRequest;
        }

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);
        });

        it('records the dedup key but stamps server-now, never the kiosk scannedAt', async () => {
            const res = await POST(liveReq({ scannedAt: new Date(Date.now() - 60_000).toISOString() }));
            expect(res.status).toBe(200);

            // No `timestamp` override -> the column default (now).
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: { personId: 1, location: 'Main Entrance', clientEventId: 'evt-live' },
            });
        });

        it('is never parked by the freshness window, however old its scannedAt', async () => {
            const res = await POST(liveReq({ scannedAt: new Date(Date.now() - 20 * 60_000).toISOString() }));
            expect((await res.json()).type).toBe('checkin');
            expect(prisma.visit.aggregate).not.toHaveBeenCalled();
            expect(processCheckin).toHaveBeenCalled();
        });

        it('is never parked by the out-of-order guard, and checks out as live (no replay id)', async () => {
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue({ id: 7 });
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({
                _max: { arrivedAt: new Date(), departedAt: new Date() },
            });
            (processCheckout as jest.Mock).mockResolvedValue(checkedOut());

            const res = await POST(liveReq());
            expect((await res.json()).type).toBe('checkout');
            expect(processCheckout).toHaveBeenCalledWith({ id: 1 }, 7, expect.any(Date), expect.anything(), expect.any(Date), false, { shownEmpty: null, clientEventId: 'evt-live' });
        });

        // The kiosk asked for a second badge, so the person is still inside.
        it('does not log a departure as made while it waits for the confirming badge', async () => {
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue({ id: 7 });
            (processCheckout as jest.Mock).mockResolvedValueOnce({ kind: 'confirm_departure', supervisorsRemaining: 1 });

            const res = await POST(liveReq());

            expect(res.status).toBe(400);
            expect((await res.json()).type).toBe('warning');
            expect(prisma.presenceEvent.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ personId: 1, direction: 'OUT', classification: null }),
            });
            expect(notifyScanOutcome).not.toHaveBeenCalled();
        });

        // Two deliveries of one event can both pass the pre-read; the unique index stops the second.
        describe('when a write collides on a unique index', () => {
            const collideOn = (field: string) => (prisma.rawBadgeLog.create as jest.Mock).mockRejectedValueOnce(
                Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: [field] } })
            );

            it('acks a scan another delivery just recorded, and still carries out recorded closes', async () => {
                collideOn('clientEventId');

                const res = await POST(liveReq());

                expect(res.status).toBe(200);
                expect((await res.json()).type).toBe('duplicate_ignored');
                expect(executePendingCloses).toHaveBeenCalledTimes(1);
                expect(notifyScanOutcome).not.toHaveBeenCalled();
            });

            it('answers 500 on any other collision, so the kiosk sends the scan again', async () => {
                const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
                collideOn('personId');

                const res = await POST(liveReq());

                expect(res.status).toBe(500);
                consoleError.mockRestore();
            });
        });

        it('still dedups a clientEventId already recorded server-side', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 5, clientEventId: 'evt-live' });

            const res = await POST(liveReq());
            expect((await res.json()).type).toBe('duplicate_ignored');
            expect(prisma.rawBadgeLog.create).not.toHaveBeenCalled();
        });
    });

    describe('kiosk close request', () => {
        const kioskReq = (body: Record<string, unknown>) => new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId: 1, ...body }),
        }) as unknown as import('next/server').NextRequest;
        const closed = () => checkedOut(true);

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1, isKeyholder: true });
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            // Inside the 3s debounce window: a close must get through anyway.
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue({ timestamp: new Date() });
            (processCloseRequest as jest.Mock).mockImplementation(async () => closed());
        });

        it('records a live close at server now, past the debounce, and re-drives after commit', async () => {
            const res = await POST(kioskReq({ intent: 'OUT', close: 'alone', clientEventId: 'evt-c' }));

            expect((await res.json()).facilityClosed).toBe(true);
            expect(processCloseRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), expect.anything(), expect.any(Date), 'evt-c', false, 'alone', null);
            expect(processCheckout).not.toHaveBeenCalled();
            expect(executePendingCloses).toHaveBeenCalled();
        });

        it('applies a replayed close at its scan time however old, never parked', async () => {
            const scannedAt = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
            const res = await POST(kioskReq({ intent: 'OUT', close: 'confirmed', clientEventId: 'evt-q', scannedAt, replay: true }));

            expect((await res.json()).type).toBe('checkout');
            expect(processCloseRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), new Date(scannedAt), 'evt-q', true, 'confirmed', null);
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({ data: expect.not.objectContaining({ reviewReason: expect.anything() }) });
        });

        it('reads an older kiosk\'s shownEmpty: true as a one-badge close', async () => {
            await POST(kioskReq({ intent: 'OUT', shownEmpty: true, clientEventId: 'evt-se', protocolVersion: 5 }));
            expect(processCloseRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Date), 'evt-se', false, 'alone', null);
        });

        it.each([
            ['an older kiosk\'s offline confirm flag', { forceCloseConfirmed: true }],
            ['an older kiosk\'s echoed token', { forceCloseToken: 'tok-q' }],
        ])('reads %s as a confirmed close', async (_label, extra) => {
            await POST(kioskReq({ clientEventId: 'evt-l', scannedAt: new Date().toISOString(), replay: true, ...extra }));
            expect(processCloseRequest).toHaveBeenCalled();
        });

        it('applies a late close from someone no longer a keyholder, flagged for review', async () => {
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1, isKeyholder: false });

            await POST(kioskReq({ intent: 'OUT', close: 'confirmed', clientEventId: 'evt-r', scannedAt: new Date().toISOString(), replay: true }));

            expect(processCloseRequest).toHaveBeenCalled();
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ reviewReason: 'close_not_keyholder' }) });
        });

        it('refuses a live close from someone who is not a keyholder: an ordinary checkout, with a message', async () => {
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1, isKeyholder: false });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue({ id: 7 });
            (processCheckout as jest.Mock).mockResolvedValue(checkedOut());

            const res = await POST(kioskReq({ intent: 'OUT', close: 'alone', clientEventId: 'evt-nk', protocolVersion: 6 }));
            const body = await res.json();

            expect(processCloseRequest).not.toHaveBeenCalled();
            expect(processCheckout).toHaveBeenCalled();
            expect(body).toMatchObject({ type: 'checkout', facilityClosed: false, closeRefused: true, message: 'Only a keyholder can close the building.' });
        });

        it('refuses a live close from a keyholder whose household is denied, like a non-keyholder', async () => {
            (prisma.person.count as jest.Mock).mockResolvedValueOnce(0);
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue({ id: 7 });
            (processCheckout as jest.Mock).mockResolvedValue(checkedOut());

            const res = await POST(kioskReq({ intent: 'OUT', close: 'alone', clientEventId: 'evt-dk', protocolVersion: 6 }));
            const body = await res.json();

            expect(processCloseRequest).not.toHaveBeenCalled();
            expect(body).toMatchObject({ type: 'checkout', facilityClosed: false, closeRefused: true });
        });

        it('flags a late close from a keyholder whose household is denied', async () => {
            (prisma.person.count as jest.Mock).mockResolvedValueOnce(0);

            await POST(kioskReq({ intent: 'OUT', close: 'confirmed', clientEventId: 'evt-dr', scannedAt: new Date().toISOString(), replay: true }));

            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ reviewReason: 'close_not_keyholder' }) });
        });

        it('re-drives recorded closes when a resend is deduped', async () => {
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue({ id: 5, clientEventId: 'evt-c' });

            const res = await POST(kioskReq({ intent: 'OUT', close: 'alone', clientEventId: 'evt-c' }));

            expect((await res.json()).type).toBe('duplicate_ignored');
            expect(processCloseRequest).not.toHaveBeenCalled();
            expect(executePendingCloses).toHaveBeenCalled();
        });

        it('refuses a close that is not a checkout', async () => {
            const res = await POST(kioskReq({ intent: 'IN', close: 'alone' }));
            expect(res.status).toBe(400);
        });

        it('passes the kiosk\'s roster time to the close', async () => {
            const rosterAsOf = new Date(Date.now() - 90_000).toISOString();
            await POST(kioskReq({ intent: 'OUT', close: 'alone', clientEventId: 'evt-r2', rosterAsOf }));
            expect(processCloseRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Date), 'evt-r2', false, 'alone', new Date(rosterAsOf));
        });

        it('refuses a rosterAsOf that is not a timestamp', async () => {
            const res = await POST(kioskReq({ intent: 'OUT', close: 'alone', rosterAsOf: 'yesterday-ish' }));
            expect(res.status).toBe(400);
            expect(processCloseRequest).not.toHaveBeenCalled();
        });

        it('refuses an unknown close kind', async () => {
            const res = await POST(kioskReq({ intent: 'OUT', close: 'maybe' }));
            expect(res.status).toBe(400);
        });

        describe('a plain keyholder OUT', () => {
            beforeEach(() => {
                (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
                (prisma.visit.findFirst as jest.Mock).mockResolvedValue({ id: 7 });
                (processCheckout as jest.Mock).mockResolvedValue(checkedOut());
            });
            const legacyArg = () => (processCheckout as jest.Mock).mock.calls[0][6];

            it('from a protocol-6 kiosk is only a checkout: the server never decides a close', async () => {
                await POST(kioskReq({ protocolVersion: 6, shownEmpty: false }));
                expect(processCloseRequest).not.toHaveBeenCalled();
                expect(legacyArg()).toBeNull();
            });

            it('from an older kiosk lets the checkout decide, carrying what the kiosk showed', async () => {
                await POST(kioskReq({ protocolVersion: 5, shownEmpty: false }));
                expect(processCloseRequest).not.toHaveBeenCalled();
                expect(legacyArg()).toEqual({ shownEmpty: false, clientEventId: null });
            });

            it('from a kiosk that declares no protocol is an older kiosk', async () => {
                await POST(kioskReq({}));
                expect(legacyArg()).toEqual({ shownEmpty: null, clientEventId: null });
            });

            it('refuses a non-boolean shownEmpty', async () => {
                const res = await POST(kioskReq({ shownEmpty: 'yes' }));
                expect(res.status).toBe(400);
            });
        });

        // How the server decides one close request from the request and the stored
        // rows: the route refuses or flags it, then the close records or holds it.
        describe('outcome table', () => {
            type Delivery = 'live' | 'replay' | 'dead';
            type Row = {
                delivery: Delivery;
                keyholder: boolean;
                kinds: ('alone' | 'confirmed')[];
                /** The kiosk's roster predates a check-in the close would sweep. */
                missed: boolean;
                clock?: 'ahead' | 'suspect';
                nearClose?: boolean;
                outcome: 'recorded' | 'held' | 'refused';
                flag: string | null;
            };
            const both: Row['kinds'] = ['alone', 'confirmed'];
            const SCANNED_AGO_MS = 60_000;
            const unseenVisit = { id: 31, personId: 7, arrivedAt: new Date(Date.now() - 2 * 60_000), person: { id: 7, name: 'Member', nickname: null, email: null } };

            beforeEach(() => {
                (processCloseRequest as jest.Mock).mockImplementation(jest.requireActual('@/lib/attendance/close').processCloseRequest);
                (processVisitCheckout as jest.Mock).mockResolvedValue([{ id: 9 }]);
                (processCheckout as jest.Mock).mockResolvedValue(checkedOut());
                (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
                (prisma.visit.findFirst as jest.Mock).mockResolvedValue({ id: 9, arrivedAt: new Date(Date.now() - 2 * 3_600_000) });
                (prisma.visit.count as jest.Mock).mockResolvedValue(0);
                (prisma.facilityClose.create as jest.Mock).mockResolvedValue({ id: 50 });
            });

            const send = async (row: Row, kind: Row['kinds'][number], clientEventId: string) => {
                (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1, isKeyholder: row.keyholder });
                (prisma.visit.findMany as jest.Mock).mockResolvedValue(row.missed ? [unseenVisit] : []);
                (prisma.facilityClose.count as jest.Mock).mockResolvedValue(row.nearClose ? 1 : 0);
                const scannedAt = row.clock === 'ahead'
                    ? new Date(Date.now() + 10 * 60_000)
                    : new Date(Date.now() - SCANNED_AGO_MS);
                const queued = row.delivery === 'replay' ? { replay: true, scannedAt: scannedAt.toISOString() }
                    : row.delivery === 'dead' ? { dead: true, deadStatus: 404, scannedAt: scannedAt.toISOString() }
                    : {};
                const before = Date.now();
                const res = await POST(kioskReq({
                    intent: 'OUT', close: kind, clientEventId, protocolVersion: 7,
                    rosterAsOf: new Date(Date.now() - 5 * 60_000).toISOString(),
                    ...queued,
                    ...(row.clock === 'suspect' ? { clockSuspect: true } : {}),
                    ...(row.nearClose ? { scanTimeUncertaintyMs: 5_000 } : {}),
                }));
                // A queued close applies at its scan time; a live one, or one from a
                // kiosk clock ahead of the server, at the server's now.
                const atScanTime = row.delivery !== 'live' && row.clock !== 'ahead';
                return { body: await res.json(), before, after: Date.now(), at: atScanTime ? scannedAt : null };
            };

            const flagOf = () => {
                const created = (prisma.rawBadgeLog.create as jest.Mock).mock.calls.at(-1)?.[0].data.reviewReason ?? null;
                const stale = (prisma.rawBadgeLog.updateMany as jest.Mock).mock.calls
                    .some(([a]) => a.where.reviewReason === null && a.data.reviewReason === 'close_stale_roster');
                // The stale-roster update writes only a row with no reason yet.
                return created ?? (stale ? 'close_stale_roster' : null);
            };
            const staleAudits = () => (prisma.auditLog.create as jest.Mock).mock.calls
                .filter(([a]) => a.data.newData?.type === 'close_stale_roster');

            const expectOutcome = (row: Row, sent: Awaited<ReturnType<typeof send>>, clientEventId: string) => {
                const inWindow = (t: Date) => {
                    if (sent.at) expect(t).toEqual(sent.at);
                    else {
                        expect(t.getTime()).toBeGreaterThanOrEqual(sent.before);
                        expect(t.getTime()).toBeLessThanOrEqual(sent.after);
                    }
                };
                if (row.outcome === 'refused') {
                    expect(processCloseRequest).not.toHaveBeenCalled();
                    expect(processCheckout).toHaveBeenCalled();
                    expect(prisma.facilityClose.create).not.toHaveBeenCalled();
                    expect(sent.body).toMatchObject({ type: 'checkout', facilityClosed: false, closeRefused: true });
                    expect(flagOf()).toBeNull();
                    return;
                }

                // The closer's own open visit, begun by the close time plus the skew,
                // departs via SCANNER at the close time, held or not.
                const ownVisitQuery = (prisma.visit.findFirst as jest.Mock).mock.calls
                    .map(([a]) => a.where).find(w => w.departedAt === null && w.personId === 1);
                const [visitId, departedAt, , via] = (processVisitCheckout as jest.Mock).mock.calls[0];
                expect(visitId).toBe(9);
                expect(via).toBe('SCANNER');
                inWindow(departedAt);
                expect(ownVisitQuery.arrivedAt.lte.getTime()).toBe(departedAt.getTime() + LATE_CLOSE_SKEW_MS);

                if (row.outcome === 'held') {
                    expect(prisma.facilityClose.create).not.toHaveBeenCalled();
                    const freed = { where: { clientEventId }, data: { clientEventId: `${clientEventId}:held` } };
                    expect(prisma.rawBadgeLog.updateMany).toHaveBeenCalledWith(freed);
                    expect(prisma.presenceEvent.updateMany).toHaveBeenCalledWith(freed);
                    expect(sent.body).toMatchObject({ type: 'checkout', facilityClosed: false });
                    expect(sent.body.closePrompt).toContain('Badge again to close');
                } else {
                    const { data } = (prisma.facilityClose.create as jest.Mock).mock.calls[0][0];
                    expect(data).toMatchObject({ closedById: 1, via: row.delivery === 'live' ? 'KIOSK' : 'KIOSK_OFFLINE', clientEventId });
                    inWindow(data.closedAt);
                    expect(sent.body).toMatchObject({ type: 'checkout', facilityClosed: true });
                }
                expect(flagOf()).toBe(row.flag);
            };

            const rows: [number, Row][] = [
                [1, { delivery: 'live', keyholder: true, kinds: ['confirmed'], missed: false, outcome: 'recorded', flag: null }],
                [2, { delivery: 'live', keyholder: true, kinds: ['confirmed'], missed: true, outcome: 'recorded', flag: 'close_stale_roster' }],
                [3, { delivery: 'live', keyholder: true, kinds: ['alone'], missed: false, outcome: 'recorded', flag: null }],
                [4, { delivery: 'live', keyholder: true, kinds: ['alone'], missed: true, outcome: 'held', flag: null }],
                [5, { delivery: 'live', keyholder: false, kinds: both, missed: false, outcome: 'refused', flag: null }],
                [5, { delivery: 'live', keyholder: false, kinds: both, missed: true, outcome: 'refused', flag: null }],
                [6, { delivery: 'replay', keyholder: false, kinds: both, missed: false, outcome: 'recorded', flag: 'close_not_keyholder' }],
                [7, { delivery: 'replay', keyholder: true, kinds: ['alone'], missed: true, outcome: 'recorded', flag: 'close_stale_roster' }],
                [8, { delivery: 'replay', keyholder: true, kinds: both, missed: false, clock: 'ahead', outcome: 'recorded', flag: 'clock_suspect' }],
                [9, { delivery: 'live', keyholder: true, kinds: both, missed: false, clock: 'suspect', outcome: 'recorded', flag: 'clock_suspect' }],
                [10, { delivery: 'replay', keyholder: true, kinds: both, missed: false, nearClose: true, outcome: 'recorded', flag: 'close_time_uncertain' }],
                [11, { delivery: 'dead', keyholder: false, kinds: both, missed: false, outcome: 'recorded', flag: 'client_dead:404' }],
            ];
            const cases = rows.flatMap(([n, row]) => row.kinds.map(kind => [n, row.delivery, kind, row.missed ? 'missed' : 'current', row.outcome, row] as const));

            it.each(cases)('row %i: %s %s close, roster %s, is %s', async (n, _d, kind, _m, _o, row) => {
                const clientEventId = `evt-row-${n}`;
                expectOutcome(row, await send(row, kind, clientEventId), clientEventId);
                expect(staleAudits()).toHaveLength(row.outcome === 'recorded' && row.missed ? 1 : 0);
            });

            it('row 12: the resend of a held close is recorded as a late close, flagged, with the stale-roster audit', async () => {
                const held = rows[3][1];
                const clientEventId = 'evt-row-12';
                expectOutcome(held, await send(held, 'alone', clientEventId), clientEventId);
                jest.clearAllMocks();

                const resend: Row = { ...held, delivery: 'replay', outcome: 'recorded', flag: 'close_stale_roster' };
                expectOutcome(resend, await send(resend, 'alone', clientEventId), clientEventId);
                expect(staleAudits()).toHaveLength(1);
                expect(staleAudits()[0][0].data).toMatchObject({ tableName: 'FacilityClose', affectedEntityId: 50, newData: { unseen: [{ visitId: 31, personId: 7 }] } });
            });

            it.each([
                ['a dead client over not keyholder and a suspect clock', { delivery: 'dead', keyholder: false, clock: 'suspect' }, 'client_dead:404'],
                ['not keyholder over a suspect clock and a nearby close', { delivery: 'replay', keyholder: false, clock: 'suspect', nearClose: true }, 'close_not_keyholder'],
                ['a suspect clock over a nearby close', { delivery: 'replay', keyholder: true, clock: 'suspect', nearClose: true }, 'clock_suspect'],
            ] as const)('flag precedence: %s', async (_label, partial, flag) => {
                const row: Row = { kinds: ['confirmed'], missed: false, outcome: 'recorded', flag, ...partial };
                const clientEventId = 'evt-precedence';
                expectOutcome(row, await send(row, 'confirmed', clientEventId), clientEventId);
            });
        });
    });

    // The debounce would swallow the supervision confirm, as it would the
    // force-close confirm that has a token for it. The exemption
    // is tied to a fresh supervisionWarnedAt stamp, no second token minted.
    describe('supervision confirm exemption from the debounce', () => {
        const scanReq = (body: Record<string, unknown>) => new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify(body),
        }) as unknown as import('next/server').NextRequest;

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            // Inside the 3s debounce window -- only a stamp past the dead-front floor gets past it.
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue({ timestamp: new Date() });
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue({ id: 7 });
            (processCheckout as jest.Mock).mockResolvedValue(
                checkedOut());
        });

        // Simulates a REAL supervisionWarnedAt of the given age against
        // whatever [gte, lte] range route.ts actually constructs, instead of
        // a blanket mockResolvedValue -- a dropped or loosened filter fails
        // this the same way it would fail against a real database.
        function mockCountForWarnedAtAge(ageMs: number) {
            const warnedAt = new Date(Date.now() - ageMs);
            (prisma.visit.count as jest.Mock).mockImplementation(
                ({ where }: { where: { supervisionWarnedAt?: { gte: Date; lte?: Date } } }) => {
                    const range = where.supervisionWarnedAt;
                    // No lte in the where clause means no upper bound, same as a
                    // real Prisma query -- so a dropped floor doesn't false-fail
                    // this helper, only the case it actually breaks (below).
                    const pastFloor = !range?.lte || warnedAt <= range.lte;
                    return Promise.resolve(range && warnedAt >= range.gte && pastFloor ? 1 : 0);
                }
            );
        }

        it('exempts a scan 2s after a supervision warning, past the dead-front floor', async () => {
            mockCountForWarnedAtAge(2000);

            const res = await POST(scanReq({ participantId: 1 }));

            expect((await res.json()).type).toBe('checkout');
            expect(processCheckout).toHaveBeenCalledWith({ id: 1 }, 7, expect.any(Date), expect.anything(), expect.any(Date), false, { shownEmpty: null, clientEventId: null });
            expect(prisma.visit.count).toHaveBeenCalledWith(expect.objectContaining({
                where: expect.objectContaining({
                    personId: 1,
                    departedAt: null,
                    deletedAt: null,
                    supervisionWarnedAt: { gte: expect.any(Date), lte: expect.any(Date) },
                }),
            }));
        });

        // A USB hardware double-read of the
        // WARNING scan itself (duplicate keystrokes ~300-800ms apart, no client
        // dedup) must debounce, NOT read as a confirm, which would be an unacknowledged
        // auto-departure.
        it('debounces a second badge 500ms after the warning -- a hardware double-read dead front', async () => {
            mockCountForWarnedAtAge(500);

            const res = await POST(scanReq({ participantId: 1 }));

            expect((await res.json()).type).toBe('ignored_debounce');
            expect(processCheckout).not.toHaveBeenCalled();
        });

        it('still debounces an ordinary double-tap with no fresh stamp and no token', async () => {
            (prisma.visit.count as jest.Mock).mockResolvedValue(0);

            const res = await POST(scanReq({ participantId: 1 }));

            expect((await res.json()).type).toBe('ignored_debounce');
            expect(processCheckout).not.toHaveBeenCalled();
        });
    });

    describe('future-dated kiosk replay', () => {
        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
        });

        function replay(scannedAt: Date) {
            return POST(new Request('http://localhost/api/scan', {
                method: 'POST',
                body: JSON.stringify({ participantId: 1, clientEventId: 'evt-f', scannedAt: scannedAt.toISOString(), replay: true }),
            }) as unknown as import('next/server').NextRequest);
        }

        it('holds an intent-less replay stamped beyond the future tolerance as clock_suspect, at server now', async () => {
            const scannedAt = new Date(Date.now() + 60 * 60_000);
            const res = await replay(scannedAt);
            expect((await res.json()).type).toBe('parked');
            expect(prisma.rawBadgeLog.create).toHaveBeenCalledWith({
                data: { personId: 1, location: 'Main Entrance', clientEventId: 'evt-f', timestamp: expect.any(Date), reviewReason: 'clock_suspect' },
            });
            const stamped = (prisma.rawBadgeLog.create as jest.Mock).mock.calls[0][0].data.timestamp as Date;
            expect(stamped.getTime()).toBeLessThanOrEqual(Date.now());
            expect(processCheckin).not.toHaveBeenCalled();
        });

        it('toggles a replay only slightly ahead of server now (small skew)', async () => {
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({ _max: { arrivedAt: null, departedAt: null } });
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);

            const res = await replay(new Date(Date.now() + 30_000));
            expect(res.status).toBe(200);
            expect(processCheckin).toHaveBeenCalled();
        });
    });

    describe('records the kiosk key\'s protocol version', () => {
        const keyFingerprint = '0123456789abcdef';
        const scanReq = (fields: Record<string, unknown>) => new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId: 1, ...fields }),
        }) as unknown as import('next/server').NextRequest;
        // The kiosk-protocol-seen write is fire-and-forget from the finally; let its promise settle.
        const settle = () => new Promise(resolve => setImmediate(resolve));

        beforeEach(() => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk', keyFingerprint });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findUnique as jest.Mock).mockResolvedValue(null);
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (prisma.visit.aggregate as jest.Mock).mockResolvedValue({ _max: { arrivedAt: null, departedAt: null } });
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockResolvedValue(checkedIn);
            (recordKioskProtocolSeen as jest.Mock).mockResolvedValue(undefined);
        });

        const recorded = () => (recordKioskProtocolSeen as jest.Mock).mock.calls;

        it('records the version under the key fingerprint', async () => {
            const res = await POST(scanReq({ protocolVersion: 6 }));
            expect(res.status).toBe(200);
            expect(recorded()).toEqual([[keyFingerprint, 6]]);
        });

        it('records an absent version as 1', async () => {
            await POST(scanReq({}));
            expect(recorded()[0][1]).toBe(1);
        });

        it('records nothing for a request refused with 400', async () => {
            const res = await POST(scanReq({ protocolVersion: 0 }));
            expect(res.status).toBe(400);
            expect(recordKioskProtocolSeen).not.toHaveBeenCalled();
        });

        it('records nothing for a replay whose own version is invalid', async () => {
            await POST(scanReq({ replay: true, clientEventId: 'evt-pv', scannedAt: new Date().toISOString(), protocolVersion: '2' }));
            expect(recordKioskProtocolSeen).not.toHaveBeenCalled();
        });

        it('records a newer version from a replay refused with 426', async () => {
            const newer = SCAN_PROTOCOL_VERSION + 1;
            const res = await POST(scanReq({ replay: true, clientEventId: 'evt-new', scannedAt: new Date().toISOString(), protocolVersion: newer }));
            expect(res.status).toBe(426);
            expect(recorded()[0][1]).toBe(newer);
        });

        it('records a newer version from an accepted live scan', async () => {
            const newer = SCAN_PROTOCOL_VERSION + 1;
            const res = await POST(scanReq({ protocolVersion: newer }));
            expect(res.status).toBe(200);
            expect(recorded()[0][1]).toBe(newer);
        });

        it('records nothing for a kiosk with no key fingerprint', async () => {
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            await POST(scanReq({ protocolVersion: 6 }));
            expect(recordKioskProtocolSeen).not.toHaveBeenCalled();
        });

        it('still answers the scan when the write fails, and logs the failure', async () => {
            (recordKioskProtocolSeen as jest.Mock).mockRejectedValue(new Error('db down'));
            const res = await POST(scanReq({ protocolVersion: 6 }));
            expect(res.status).toBe(200);
            expect(processCheckin).toHaveBeenCalled();
            await settle();
            expect(logger.error).toHaveBeenCalledWith('Failed to record kiosk protocol version:', expect.any(Error));
        });
    });
    describe('trace lines inside the scan transaction', () => {
        let sink: string;
        const traced = () => existsSync(sink)
            ? readFileSync(sink, 'utf8').trim().split('\n').map(l => JSON.parse(l).event.name)
            : [];
        const scan = () => POST(new Request('http://localhost/api/scan', {
            method: 'POST',
            body: JSON.stringify({ participantId: 1 }),
        }) as unknown as import('next/server').NextRequest);

        beforeEach(() => {
            sink = join(mkdtempSync(join(tmpdir(), 'scan-trace-')), 'trace.ndjson');
            startSpecTrace(sink);
            (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
            (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: 1 });
            (prisma.rawBadgeLog.findFirst as jest.Mock).mockResolvedValue(null);
            (processCheckin as jest.Mock).mockImplementation(async () => {
                specTrace('VisitOpen', { p: 1, visitId: 9 });
                return checkedIn;
            });
            (processCheckout as jest.Mock).mockImplementation(async () => {
                specTrace('VisitDepart', { p: 1, visitId: 9 });
                return checkedOut();
            });
        });

        afterEach(() => {
            startSpecTrace(null);
            (prisma.presenceEvent.create as jest.Mock).mockResolvedValue({ id: 1 });
        });

        it.each([
            ['arrival', null, 'VisitOpen'],
            ['departure', { id: 9 }, 'VisitDepart'],
        ])('drops the %s trace when the transaction rolls back', async (_label, activeVisit, event) => {
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(activeVisit);
            (prisma.presenceEvent.create as jest.Mock).mockRejectedValue(new Error('rollback'));
            const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

            const res = await scan();

            expect(res.status).toBe(500);
            expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('POST /api/scan'), expect.any(Error));
            consoleError.mockRestore();
            expect(specTrace).toHaveBeenCalledWith(event, expect.anything());
            expect(traced()).not.toContain(event);
            expect(traced()).not.toContain('ScanCommit');
        });

        it.each([
            ['arrival', null, 'VisitOpen'],
            ['departure', { id: 9 }, 'VisitDepart'],
        ])('writes the %s trace only once the transaction commits, before ScanCommit', async (_label, activeVisit, event) => {
            (prisma.visit.findFirst as jest.Mock).mockResolvedValue(activeVisit);
            let beforeCommit: string[] = [];
            (prisma.presenceEvent.create as jest.Mock).mockImplementation(async () => {
                beforeCommit = traced();
                return { id: 1 };
            });

            const res = await scan();

            expect(res.status).toBe(200);
            expect(beforeCommit).not.toContain(event);
            expect(traced()).toEqual(['ScanRequest', event, 'ScanCommit']);
        });
    });
});
