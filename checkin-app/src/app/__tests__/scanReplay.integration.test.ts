/**
 * @jest-environment node
 */
/**
 * Kiosk replay idempotency against the real DB: a queued scan carries clientEventId + scannedAt + `replay:
 * true`, and
 * replay must dedup, toggle with the original scan time, and park instead of
 * toggling when stale or out-of-order. The live attempt carries the same
 * clientEventId but no flag, so none of those guards apply to it.
 */
import { POST } from '@/app/api/scan/route';
import prisma from '@/lib/prisma';
import { authenticateRequest } from '@/lib/auth';
import { SCAN_PROTOCOL_VERSION } from '@/lib/scanProtocol';
import type { Person } from '@/generated/prisma/client';
import { fixtureClient } from '@/lib/dev/fixtureClient';

jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/notifications', () => ({
    sendCheckinNotifications: jest.fn().mockResolvedValue(undefined),
    sendNotification: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/logger', () => ({
    logBackendError: jest.fn(),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const TAG = 'scan-replay-test';

function scanReq(body: Record<string, unknown>) {
    return new Request('http://localhost/api/scan', {
        method: 'POST',
        body: JSON.stringify(body),
    }) as unknown as import('next/server').NextRequest;
}

describe('Scan replay — clientEventId dedup and freshness window (real DB)', () => {
    let keyholder: Person;
    let member: Person;
    const householdIds: number[] = [];

    beforeAll(async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        keyholder = await fixtureClient.person.create({
            data: { name: 'Replay Key', email: `key-${TAG}@example.com`, isKeyholder: true, isHouseholdLead: true, household: { create: { name: 'Test HH' } } },
        });
        householdIds.push(keyholder.householdId);
        member = await fixtureClient.person.create({
            data: { name: 'Replay Member', email: `member-${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: 'Test HH' } } },
        });
        householdIds.push(member.householdId);

        // Keep the facility open for the whole suite: member check-ins require an
        // active keyholder, and this is testing replay, not facility-open gating.
        await prisma.visit.create({ data: { personId: keyholder.id, arrivedAt: new Date(0), arrivedVia: 'SCANNER' } });
    });

    // A close fences a replayed IN scanned before it; push other suites' recent
    // closes out of the way so these cases test only what they set up.
    beforeEach(async () => {
        await prisma.facilityClose.updateMany({ where: { closedAt: { gt: new Date(Date.now() - 2 * 86_400_000) } }, data: { closedAt: new Date(0) } });
    });

    afterEach(async () => {
        await prisma.visit.deleteMany({ where: { personId: member.id } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId: member.id } });
    });

    afterAll(async () => {
        await prisma.visit.deleteMany({ where: { personId: { in: [keyholder.id, member.id] } } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId: { in: [keyholder.id, member.id] } } });
        await prisma.person.deleteMany({ where: { id: { in: [keyholder.id, member.id] } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    });

    it('redelivering the same clientEventId dedups instead of toggling a second time', async () => {
        // The real sequence: a live attempt whose ack was lost, then the drain's
        // redelivery of the same event.
        const scannedAt = new Date().toISOString();
        const first = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-dedup', scannedAt }));
        expect((await first.json()).type).toBe('checkin');

        const retry = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-dedup', scannedAt, replay: true }));
        expect(retry.status).toBe(200);
        expect((await retry.json()).type).toBe('duplicate_ignored');

        const visits = await prisma.visit.findMany({ where: { personId: member.id } });
        expect(visits).toHaveLength(1);
    });

    it('a fresh replay toggles using scannedAt as the recorded arrival time', async () => {
        const scannedAt = new Date(Date.now() - 60_000); // 1 min ago, within W
        const res = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-fresh', scannedAt: scannedAt.toISOString(), replay: true }));
        expect((await res.json()).type).toBe('checkin');

        const visit = await prisma.visit.findFirst({ where: { personId: member.id } });
        expect(visit?.arrivedAt.getTime()).toBe(scannedAt.getTime());
    });

    it('a LIVE scan is never parked by the freshness window and arrives at server-now', async () => {
        const scannedAt = new Date(Date.now() - 20 * 60_000); // stale, but no replay flag
        const res = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-live-stale', scannedAt: scannedAt.toISOString() }));
        expect((await res.json()).type).toBe('checkin');

        const visit = await prisma.visit.findFirst({ where: { personId: member.id } });
        expect(visit?.arrivedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    });

    it('a replay older than the freshness window parks instead of toggling', async () => {
        const scannedAt = new Date(Date.now() - 20 * 60_000); // 20 min ago > 10 min W
        const res = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-stale', scannedAt: scannedAt.toISOString(), replay: true }));
        expect(res.status).toBe(200);
        expect((await res.json()).type).toBe('parked');

        expect(await prisma.visit.findFirst({ where: { personId: member.id } })).toBeNull();
        const log = await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-stale' } });
        expect(log?.reviewReason).toBe('stale_replay');
    });

    it('a fresh replay whose scannedAt is older than a later departure parks (out-of-order guard)', async () => {
        // Live check-in/check-out first, well past the 3s debounce -- each
        // RawBadgeLog row is backdated after being written since the debounce
        // pre-read runs against real "now", not scannedAt. This
        // isolates the out-of-order guard without tripping the debounce.
        await POST(scanReq({ participantId: member.id }));
        await prisma.rawBadgeLog.updateMany({ where: { personId: member.id }, data: { timestamp: new Date(Date.now() - 5000) } });
        await POST(scanReq({ participantId: member.id }));
        await prisma.rawBadgeLog.updateMany({ where: { personId: member.id }, data: { timestamp: new Date(Date.now() - 5000) } });

        // A queued check-in from BEFORE that departure arrives late — state has
        // moved past it.
        const scannedAt = new Date(Date.now() - 4000);
        const res = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-out-of-order', scannedAt: scannedAt.toISOString(), replay: true }));
        expect(res.status).toBe(200);
        expect((await res.json()).type).toBe('parked');

        const log = await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-out-of-order' } });
        expect(log?.reviewReason).toBe('out_of_order');
    });

    // A naive "most-recently-arrived visit" pick can miss a departedAt
    // that belongs to an OLDER-arrived visit -- e.g. a same-day resolution
    // writes a departedAt at resolution time on a visit that arrived
    // earlier than another visit's own arrival. The guard must compare the
    // true max across all of the participant's visit activity.
    it('parks on an older-arrived visit\'s newer departedAt, not just the latest-arrived visit', async () => {
        const now = Date.now();
        // Visit A: arrived earliest, but departed most recently (e.g. resolved late).
        await prisma.visit.create({
            data: { personId: member.id, arrivedAt: new Date(now - 10 * 60_000), departedAt: new Date(now - 60_000), arrivedVia: 'SCANNER' },
        });
        // Visit B: arrived more recently than A, but departed before A's departure.
        await prisma.visit.create({
            data: { personId: member.id, arrivedAt: new Date(now - 8 * 60_000), departedAt: new Date(now - 7 * 60_000), arrivedVia: 'SCANNER' },
        });

        // Replay dated between B's activity and A's departedAt -- state (via A)
        // has moved past it, even though B is the most-recently-arrived visit.
        const scannedAt = new Date(now - 3 * 60_000);
        const res = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-f7-max-departed', scannedAt: scannedAt.toISOString(), replay: true }));
        expect(res.status).toBe(200);
        expect((await res.json()).type).toBe('parked');

        const log = await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-f7-max-departed' } });
        expect(log?.reviewReason).toBe('out_of_order');
    });

    // The park is only half the story — a parked row nobody can see is
    // invariant 3 broken. This closes the loop end to end against the real DB:
    // park via the route, then run the EXACT query GET /api/system-status/
    // unsynced-scans runs and prove the row is in it, and that a dismiss takes
    // it back out. The route's own filter/admission are unit-tested; what only
    // Postgres can settle is that `reviewReason != null AND reviewedAt = null`
    // actually selects what /api/scan just wrote.
    it('a parked replay surfaces in the unsynced-scans list query until it is dismissed', async () => {
        const scannedAt = new Date(Date.now() - 40 * 60_000); // 40 min ago > 10 min W
        const res = await POST(scanReq({ participantId: member.id, clientEventId: 'evt-d7-surfaces', scannedAt: scannedAt.toISOString(), replay: true }));
        expect((await res.json()).type).toBe('parked');

        const queue = () => prisma.rawBadgeLog.findMany({
            where: { reviewReason: { not: null }, reviewedAt: null, personId: member.id },
            select: { id: true, timestamp: true, reviewReason: true, person: { select: { id: true, name: true } } },
            orderBy: { timestamp: 'desc' },
            take: 100,
        });

        const parked = await queue();
        expect(parked).toHaveLength(1);
        expect(parked[0].reviewReason).toBe('stale_replay');
        expect(parked[0].person?.name).toBe('Replay Member');
        expect(parked[0].timestamp.getTime()).toBe(scannedAt.getTime());

        // The dismiss's guarded write, stamping both columns.
        const dismissed = await prisma.rawBadgeLog.updateMany({
            where: { id: parked[0].id, reviewReason: { not: null }, reviewedAt: null },
            data: { reviewedAt: new Date(), reviewedBy: keyholder.id },
        });
        expect(dismissed.count).toBe(1);

        expect(await queue()).toHaveLength(0);
        // reviewReason survives the dismissal — the row keeps saying why it parked.
        const after = await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-d7-surfaces' } });
        expect(after?.reviewReason).toBe('stale_replay');
        expect(after?.reviewedBy).toBe(keyholder.id);
    });

    // Server-side DLQ ingest. A dead-lettered outbox row parks with a
    // client_dead:<status> reviewReason and must surface in the unsynced-scans list
    // (reviewReason != null), without this test depending on that list's route code.
    it('a dead-lettered event parks with client_dead:<status> and surfaces in the unsynced-scans query shape', async () => {
        const scannedAt = new Date(Date.now() - 5 * 60_000);
        const res = await POST(scanReq({
            participantId: member.id, clientEventId: 'evt-dead-dlq', scannedAt: scannedAt.toISOString(), dead: true, deadStatus: 404,
        }));
        expect(res.status).toBe(200);
        expect((await res.json()).type).toBe('parked');

        expect(await prisma.visit.findFirst({ where: { personId: member.id } })).toBeNull();

        const log = await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-dead-dlq' } });
        expect(log?.reviewReason).toBe('client_dead:404');
        expect(log?.timestamp.getTime()).toBe(scannedAt.getTime());

        // The unsynced-scans query shape.
        const unsynced = await prisma.rawBadgeLog.findMany({
            where: { personId: member.id, reviewReason: { not: null } },
        });
        expect(unsynced.map((r) => r.clientEventId)).toContain('evt-dead-dlq');
    });

    it('re-sending a dead-lettered event with the same clientEventId dedups instead of parking twice', async () => {
        const scannedAt = new Date(Date.now() - 2 * 60_000);
        const first = await POST(scanReq({
            participantId: member.id, clientEventId: 'evt-dead-retry', scannedAt: scannedAt.toISOString(), dead: true, deadStatus: 400,
        }));
        expect((await first.json()).type).toBe('parked');

        const retry = await POST(scanReq({
            participantId: member.id, clientEventId: 'evt-dead-retry', scannedAt: scannedAt.toISOString(), dead: true, deadStatus: 400,
        }));
        expect((await retry.json()).type).toBe('duplicate_ignored');

        const rows = await prisma.rawBadgeLog.findMany({ where: { clientEventId: 'evt-dead-retry' } });
        expect(rows).toHaveLength(1);
    });

    // A corrupt read (two badges run together, a UPC) can never resolve to a
    // person; it still lands in the review queue, once, keyed by what was read.
    it('a dead-lettered unresolvable read parks with no person, surfaces for review, and dedups', async () => {
        const scannedAt = new Date(Date.now() - 2 * 60_000);
        const body = {
            participantId: 1234512345123, clientEventId: 'evt-dead-unresolvable',
            scannedAt: scannedAt.toISOString(), dead: true, deadStatus: 400,
        };
        try {
            const first = await POST(scanReq(body));
            expect(first.status).toBe(200);
            expect((await first.json()).type).toBe('parked');

            const retry = await POST(scanReq(body));
            expect((await retry.json()).type).toBe('duplicate_ignored');

            const rows = await prisma.rawBadgeLog.findMany({ where: { clientEventId: 'evt-dead-unresolvable' } });
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                personId: null,
                scannedValue: '1234512345123',
                reviewReason: 'client_dead:unresolvable',
                reviewedAt: null,
            });
            expect(rows[0].timestamp.getTime()).toBe(scannedAt.getTime());
        } finally {
            await prisma.rawBadgeLog.deleteMany({ where: { clientEventId: 'evt-dead-unresolvable' } });
        }
    });

    // A refused replay would block the head of the kiosk's queue, so the server
    // parks it in one hop, as the kiosk's dead-letter pass would have.
    it('a replay naming no one parks for review instead of 404ing, and dedups', async () => {
        const scannedAt = new Date(Date.now() - 2 * 60_000);
        const body = {
            participantId: 2147483000, clientEventId: 'evt-replay-unresolvable',
            scannedAt: scannedAt.toISOString(), replay: true, intent: 'IN',
        };
        try {
            const first = await POST(scanReq(body));
            expect(first.status).toBe(200);
            expect((await first.json()).type).toBe('parked');

            const retry = await POST(scanReq(body));
            expect((await retry.json()).type).toBe('duplicate_ignored');

            const rows = await prisma.rawBadgeLog.findMany({ where: { clientEventId: 'evt-replay-unresolvable' } });
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                personId: null,
                scannedValue: '2147483000',
                reviewReason: 'client_dead:unresolvable',
            });
        } finally {
            await prisma.rawBadgeLog.deleteMany({ where: { clientEventId: 'evt-replay-unresolvable' } });
        }
    });

    it('rejects dead:true and replay:true together', async () => {
        const res = await POST(scanReq({
            participantId: member.id, clientEventId: 'evt-dead-and-replay',
            scannedAt: new Date().toISOString(), dead: true, replay: true,
        }));
        expect(res.status).toBe(400);
        expect(await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-dead-and-replay' } })).toBeNull();
    });

    it('accepts a declared protocolVersion this server speaks, absent included', async () => {
        for (const extra of [{}, { protocolVersion: 1 }, { protocolVersion: 2 }, { protocolVersion: SCAN_PROTOCOL_VERSION }]) {
            const res = await POST(scanReq({ participantId: member.id, ...extra }));
            expect(res.status).toBe(200);
            // Toggle back so each iteration starts checked out.
            await prisma.visit.deleteMany({ where: { personId: member.id } });
        }
    });

    it('accepts a LIVE scan declaring a newer protocolVersion — a version race must not block the door', async () => {
        const res = await POST(scanReq({ participantId: member.id, protocolVersion: SCAN_PROTOCOL_VERSION + 1 }));
        expect(res.status).toBe(200);
        expect(await prisma.visit.findFirst({ where: { personId: member.id } })).not.toBeNull();
        await prisma.visit.deleteMany({ where: { personId: member.id } });
    });

    it('426-bounces a replay declaring a newer protocolVersion, writing nothing', async () => {
        const res = await POST(scanReq({
            participantId: member.id, clientEventId: 'evt-too-new-replay',
            scannedAt: new Date().toISOString(), replay: true, protocolVersion: SCAN_PROTOCOL_VERSION + 1,
        }));
        expect(res.status).toBe(426);
        expect((await res.json()).error).toMatch(/protocolVersion/);
        expect(await prisma.visit.findFirst({ where: { personId: member.id } })).toBeNull();
        expect(await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-too-new-replay' } })).toBeNull();
    });

    it('426-bounces a dead-letter declaring a newer protocolVersion, writing nothing', async () => {
        const res = await POST(scanReq({
            participantId: member.id, clientEventId: 'evt-too-new-dead',
            scannedAt: new Date().toISOString(), dead: true, protocolVersion: SCAN_PROTOCOL_VERSION + 1,
        }));
        expect(res.status).toBe(426);
        expect(await prisma.rawBadgeLog.findUnique({ where: { clientEventId: 'evt-too-new-dead' } })).toBeNull();
    });

    it('rejects a malformed protocolVersion', async () => {
        for (const bad of ['2', 0, 1.5, null]) {
            const res = await POST(scanReq({ participantId: member.id, protocolVersion: bad }));
            expect(res.status).toBe(400);
        }
    });

    // A scan is trusted by default AND raised for review.
    // An intent-carrying replay applies at its scan time however late; a stale,
    // out-of-order or clock-suspect one is also flagged on the review queue.
    describe('trusted replays carrying a displayed intent', () => {
        const MIN = 60_000;
        const replayOf = (id: string, at: Date, intent: 'IN' | 'OUT', extra: Record<string, unknown> = {}) =>
            POST(scanReq({ participantId: member.id, clientEventId: id, scannedAt: at.toISOString(), replay: true, intent, protocolVersion: SCAN_PROTOCOL_VERSION, ...extra }));
        const reasonOf = async (id: string) => (await prisma.rawBadgeLog.findUnique({ where: { clientEventId: id } }))?.reviewReason;

        describe('a scan time uncertain against a close', () => {
            const UNCERTAINTY = { scanTimeUncertaintyMs: 8_000 };
            const closeAt = (closedAt: Date) => prisma.facilityClose.create({ data: { closedAt, via: 'NIGHTLY_SWEEP' } });

            afterEach(async () => {
                await prisma.facilityClose.updateMany({ where: { closedAt: { gt: new Date(Date.now() - 2 * 86_400_000) } }, data: { closedAt: new Date(0) } });
            });

            it('an IN the nightly close fences is flagged by the fence', async () => {
                const closedAt = new Date(Date.now() - 5 * MIN);
                await closeAt(closedAt);
                await replayOf('evt-u-fenced', new Date(closedAt.getTime() + 5_000), 'IN', UNCERTAINTY);
                expect(await reasonOf('evt-u-fenced')).toBe('closed_before_delivery');
            });

            it('an IN beyond every fence but inside the uncertainty is applied and flagged', async () => {
                const closedAt = new Date(Date.now() - 5 * MIN);
                await prisma.facilityClose.create({ data: { closedAt, via: 'KIOSK_OFFLINE' } });
                const at = new Date(closedAt.getTime() + 5_000);
                expect((await (await replayOf('evt-u-open', at, 'IN', UNCERTAINTY)).json()).type).not.toBe('parked');
                const visit = await prisma.visit.findFirst({ where: { personId: member.id } });
                expect(visit?.arrivedAt.getTime()).toBe(at.getTime());
                expect(visit?.departedAt).toBeNull();
                expect(await reasonOf('evt-u-open')).toBe('close_time_uncertain');
            });

            it('the same scan outside its uncertainty is not flagged', async () => {
                const closedAt = new Date(Date.now() - 5 * MIN);
                await prisma.facilityClose.create({ data: { closedAt, via: 'KIOSK_OFFLINE' } });
                await replayOf('evt-u-clear', new Date(closedAt.getTime() + 5_000), 'IN', { scanTimeUncertaintyMs: 1_000 });
                expect(await reasonOf('evt-u-clear')).toBeNull();
            });

            it('an older kiosk sending no uncertainty is not flagged', async () => {
                const closedAt = new Date(Date.now() - 5 * MIN);
                await prisma.facilityClose.create({ data: { closedAt, via: 'KIOSK_OFFLINE' } });
                await replayOf('evt-u-old', new Date(closedAt.getTime() + 5_000), 'IN', { protocolVersion: 7 });
                expect(await reasonOf('evt-u-old')).toBeNull();
            });

            it('names the uncertainty over a mere late delivery', async () => {
                const closedAt = new Date(Date.now() - 60 * MIN);
                await prisma.facilityClose.create({ data: { closedAt, via: 'KIOSK_OFFLINE' } });
                await replayOf('evt-u-stale', new Date(closedAt.getTime() + 5_000), 'IN', UNCERTAINTY);
                expect(await reasonOf('evt-u-stale')).toBe('close_time_uncertain');
            });

            it('a queued close near another close still closes, flagged', async () => {
                const closedAt = new Date(Date.now() - 5 * MIN);
                await closeAt(closedAt);
                const res = await POST(scanReq({
                    participantId: keyholder.id, clientEventId: 'evt-u-close', scannedAt: new Date(closedAt.getTime() - 3_000).toISOString(),
                    replay: true, intent: 'OUT', close: 'alone', protocolVersion: SCAN_PROTOCOL_VERSION, ...UNCERTAINTY,
                }));
                expect(res.status).toBe(200);
                expect(await prisma.facilityClose.count({ where: { clientEventId: 'evt-u-close' } })).toBe(1);
                expect(await reasonOf('evt-u-close')).toBe('close_time_uncertain');
                await prisma.visit.create({ data: { personId: keyholder.id, arrivedAt: new Date(0), arrivedVia: 'SCANNER' } });
            });

            it('a malformed uncertainty parks a replay rather than bouncing the queue', async () => {
                const res = await replayOf('evt-u-bad', new Date(Date.now() - MIN), 'IN', { scanTimeUncertaintyMs: -1 });
                expect((await res.json()).type).toBe('parked');
                expect(await prisma.visit.findFirst({ where: { personId: member.id } })).toBeNull();
            });
        });

        it('an older kiosk\'s stale IN still parks, unapplied', async () => {
            const at = new Date(Date.now() - 40 * MIN);
            expect((await (await replayOf('evt-t-old-kiosk', at, 'IN', { protocolVersion: 4 })).json()).type).toBe('parked');
            expect(await prisma.visit.findFirst({ where: { personId: member.id } })).toBeNull();
            expect(await reasonOf('evt-t-old-kiosk')).toBe('stale_replay');
        });

        it('a stale IN checks in at its scan time and is flagged stale_replay', async () => {
            const at = new Date(Date.now() - 40 * MIN);
            expect((await (await replayOf('evt-t-stale-in', at, 'IN')).json()).type).toBe('checkin');
            const v = await prisma.visit.findFirstOrThrow({ where: { personId: member.id } });
            expect(v.arrivedAt.getTime()).toBe(at.getTime());
            expect(v.departedAt).toBeNull();
            expect(await reasonOf('evt-t-stale-in')).toBe('stale_replay');
        });

        it('a stale OUT checks out at its scan time and is flagged stale_replay', async () => {
            const visit = await prisma.visit.create({ data: { personId: member.id, arrivedAt: new Date(Date.now() - 90 * MIN), arrivedVia: 'SCANNER' } });
            const at = new Date(Date.now() - 40 * MIN);
            expect((await (await replayOf('evt-t-stale-out', at, 'OUT')).json()).type).toBe('checkout');
            const v = await prisma.visit.findUniqueOrThrow({ where: { id: visit.id } });
            expect(v.departedAt?.getTime()).toBe(at.getTime());
            expect(await reasonOf('evt-t-stale-out')).toBe('stale_replay');
        });

        it('a clock-suspect IN checks in and is flagged clock_suspect', async () => {
            const at = new Date(Date.now() - 2 * MIN);
            expect((await (await replayOf('evt-t-clock', at, 'IN', { clockSuspect: true })).json()).type).toBe('checkin');
            expect((await prisma.visit.findFirstOrThrow({ where: { personId: member.id } })).arrivedAt.getTime()).toBe(at.getTime());
            expect(await reasonOf('evt-t-clock')).toBe('clock_suspect');
        });

        it('an IN stamped ahead of server now checks in at server now, flagged clock_suspect', async () => {
            const before = Date.now();
            expect((await (await replayOf('evt-t-ahead', new Date(before + 60 * MIN), 'IN')).json()).type).toBe('checkin');
            const arrived = (await prisma.visit.findFirstOrThrow({ where: { personId: member.id } })).arrivedAt.getTime();
            expect(arrived).toBeGreaterThanOrEqual(before);
            expect(arrived).toBeLessThanOrEqual(Date.now());
            expect(await reasonOf('evt-t-ahead')).toBe('clock_suspect');
        });

        it('an out-of-order OUT departs only the visit it fell in, pulling back the cron stamp; the later visit stays open', async () => {
            const first = await prisma.visit.create({ data: {
                personId: member.id, arrivedAt: new Date(Date.now() - 300 * MIN), arrivedVia: 'SCANNER',
                departedAt: new Date(Date.now() - 120 * MIN), departedVia: 'AUTO_CLOSE',
            } });
            const later = await prisma.visit.create({ data: { personId: member.id, arrivedAt: new Date(Date.now() - 60 * MIN), arrivedVia: 'SCANNER' } });
            const at = new Date(Date.now() - 200 * MIN);
            expect((await (await replayOf('evt-t-ooo-out', at, 'OUT')).json()).type).toBe('checkout');

            const f = await prisma.visit.findUniqueOrThrow({ where: { id: first.id } });
            expect(f.departedAt?.getTime()).toBe(at.getTime());
            expect(f.departedVia).toBe('SCANNER');
            expect((await prisma.visit.findUniqueOrThrow({ where: { id: later.id } })).departedAt).toBeNull();
            expect(await reasonOf('evt-t-ooo-out')).toBe('out_of_order');
        });

        it('an out-of-order OUT departs the visit open at its time, though another visit has a later departure', async () => {
            const open = await prisma.visit.create({ data: {
                personId: member.id, arrivedAt: new Date(Date.now() - 90 * MIN), arrivedVia: 'SCANNER', arrivedLive: false,
            } });
            const otherDeparted = new Date(Date.now() - 20 * MIN);
            const other = await prisma.visit.create({ data: {
                personId: member.id, arrivedAt: new Date(Date.now() - 120 * MIN), arrivedVia: 'TYPED', departedAt: otherDeparted, departedVia: 'TYPED',
            } });
            const at = new Date(Date.now() - 40 * MIN);
            expect((await (await replayOf('evt-t-ooo-open', at, 'OUT')).json()).type).toBe('checkout');

            expect((await prisma.visit.findUniqueOrThrow({ where: { id: open.id } })).departedAt?.getTime()).toBe(at.getTime());
            expect((await prisma.visit.findUniqueOrThrow({ where: { id: other.id } })).departedAt?.getTime()).toBe(otherDeparted.getTime());
            expect(await reasonOf('evt-t-ooo-open')).toBe('out_of_order');
        });

        it('an out-of-order OUT before a later visit\'s arrival never departs that visit', async () => {
            const later = await prisma.visit.create({ data: { personId: member.id, arrivedAt: new Date(Date.now() - 5 * MIN), arrivedVia: 'SCANNER' } });
            const res = await replayOf('evt-t-ooo-before', new Date(Date.now() - 8 * MIN), 'OUT');
            expect((await res.json()).type).toBe('parked');
            expect((await prisma.visit.findUniqueOrThrow({ where: { id: later.id } })).departedAt).toBeNull();
            expect(await reasonOf('evt-t-ooo-before')).toBe('out_of_order');
        });

        it('an out-of-order OUT against a departure someone recorded is held, changing nothing', async () => {
            const departed = new Date(Date.now() - 20 * MIN);
            const v = await prisma.visit.create({ data: {
                personId: member.id, arrivedAt: new Date(Date.now() - 90 * MIN), arrivedVia: 'SCANNER', departedAt: departed, departedVia: 'TYPED',
            } });
            expect((await (await replayOf('evt-t-ooo-typed', new Date(Date.now() - 40 * MIN), 'OUT')).json()).type).toBe('parked');
            expect((await prisma.visit.findUniqueOrThrow({ where: { id: v.id } })).departedAt?.getTime()).toBe(departed.getTime());
            expect(await reasonOf('evt-t-ooo-typed')).toBe('out_of_order');
        });

        it('an out-of-order IN is held, changing nothing', async () => {
            const v = await prisma.visit.create({ data: {
                personId: member.id, arrivedAt: new Date(Date.now() - 30 * MIN), arrivedVia: 'SCANNER', departedAt: new Date(Date.now() - 5 * MIN), departedVia: 'SCANNER',
            } });
            expect((await (await replayOf('evt-t-ooo-in', new Date(Date.now() - 60 * MIN), 'IN')).json()).type).toBe('parked');
            expect(await prisma.visit.count({ where: { personId: member.id } })).toBe(1);
            expect((await prisma.visit.findUniqueOrThrow({ where: { id: v.id } })).departedAt).not.toBeNull();
            expect(await reasonOf('evt-t-ooo-in')).toBe('out_of_order');
        });

        describe('an OUT after a machine departure stamped before its close ran', () => {
            const departedBy = async (departedVia: 'AUTO_CLOSE' | 'FACILITY_CLOSE', via: 'NIGHTLY_SWEEP' | 'KIOSK_OFFLINE') => {
                const close = await prisma.facilityClose.create({ data: { closedAt: new Date(Date.now() - 60 * MIN), via } });
                return prisma.visit.create({ data: {
                    personId: member.id, arrivedAt: new Date(Date.now() - 300 * MIN), arrivedVia: 'SCANNER',
                    departedAt: new Date(Date.now() - 120 * MIN), departedVia, facilityCloseId: close.id,
                } });
            };

            it('moves a nightly departure to an OUT scanned before the run', async () => {
                const v = await departedBy('AUTO_CLOSE', 'NIGHTLY_SWEEP');
                const at = new Date(Date.now() - 90 * MIN);
                expect((await (await replayOf('evt-late-run', at, 'OUT')).json()).type).not.toBe('parked');
                const moved = await prisma.visit.findUniqueOrThrow({ where: { id: v.id } });
                expect(moved.departedAt?.getTime()).toBe(at.getTime());
                expect(moved.departedVia).toBe('SCANNER');
                expect(moved.facilityCloseId).toBeNull();
            });

            it('leaves a nightly departure alone for an OUT scanned after the run', async () => {
                const v = await departedBy('AUTO_CLOSE', 'NIGHTLY_SWEEP');
                expect((await (await replayOf('evt-after-run', new Date(Date.now() - 30 * MIN), 'OUT')).json()).type).toBe('parked');
                const kept = await prisma.visit.findUniqueOrThrow({ where: { id: v.id } });
                expect(kept.departedAt?.getTime()).toBe(v.departedAt?.getTime());
                expect(kept.departedVia).toBe('AUTO_CLOSE');
            });

            it('leaves a keyholder close\'s departure alone', async () => {
                const v = await departedBy('FACILITY_CLOSE', 'KIOSK_OFFLINE');
                expect((await (await replayOf('evt-facility', new Date(Date.now() - 90 * MIN), 'OUT')).json()).type).toBe('parked');
                const kept = await prisma.visit.findUniqueOrThrow({ where: { id: v.id } });
                expect(kept.departedAt?.getTime()).toBe(v.departedAt?.getTime());
                expect(kept.departedVia).toBe('FACILITY_CLOSE');
            });
        });
    });
});
