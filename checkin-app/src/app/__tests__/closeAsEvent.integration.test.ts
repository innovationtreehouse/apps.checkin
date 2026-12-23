/**
 * @jest-environment node
 */
/**
 * A close is one recorded event: the kiosk decides, the server records the
 * close with the keyholder's checkout and carries it out from that row. Each
 * case is one item of the check-in modeling brief (MC-*) or the intended
 * state machine.
 */
import { POST } from '@/app/api/scan/route';
import prisma from '@/lib/prisma';
import { authenticateRequest } from '@/lib/auth';
import { correctCloseTime, executePendingCloses } from '@/lib/attendance/close';
import { getFullAttendance, invalidateAttendanceCache } from '@/lib/getFullAttendance';
import type { Person, Visit } from '@/generated/prisma/client';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { roleRows } from '@/lib/dev/fixtureRoles';
import { SUPERVISION_CONFIRM_DEADFRONT_MS } from '@/lib/attendance/scan';
import { SCAN_PROTOCOL_VERSION } from '@/lib/scanProtocol';

jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/notifications', () => ({
    sendCheckinNotifications: jest.fn().mockResolvedValue(undefined),
    sendNotification: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/postEventEmails', () => ({ processPostEventEmails: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/logger', () => ({
    logBackendError: jest.fn(),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const TAG = 'close-as-event-test';
const HOUR = 3_600_000;

const scan = (body: Record<string, unknown>) => POST(new Request('http://localhost/api/scan', {
    method: 'POST',
    body: JSON.stringify(body),
}) as unknown as import('next/server').NextRequest);

describe('close as one recorded event (real DB)', () => {
    let k: Person;
    let k2: Person;
    let m: Person;
    let board: Person;
    let youth: Person;
    let people: Person[];
    let closeIdFloor: number;

    beforeAll(async () => {
        const mk = (name: string, isKeyholder: boolean) => fixtureClient.person.create({
            data: { name, email: `${name.toLowerCase()}-${TAG}@example.com`, isKeyholder, isHouseholdLead: true, household: { create: { name: 'Test HH' } } },
        });
        k = await mk('Key', true);
        k2 = await mk('Key2', true);
        m = await mk('Member', false);
        board = await fixtureClient.person.create({
            data: {
                name: 'Board', email: `board-${TAG}@example.com`, isDeclaredAdult: true, isKeyholder: false,
                isBoardMember: true, roles: roleRows({ isBoardMember: true }),
                isHouseholdLead: true, household: { create: { name: 'Test HH' } },
            },
        });
        // In the Board member's household, so the Board member leaving takes away the youth's only cover.
        youth = await fixtureClient.person.create({
            data: { name: 'Youth', email: `youth-${TAG}@example.com`, dateOfBirth: at(12 * 365 * 24 * HOUR), householdId: board.householdId },
        });
        people = [k, k2, m, board, youth];
    });

    // The sweep is facility-wide: start every test from an empty building.
    beforeEach(async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });
        await prisma.visit.updateMany({ where: { departedAt: null }, data: { departedAt: new Date(0) } });
        await prisma.facilityClose.updateMany({ where: { executedAt: null }, data: { executedAt: new Date(0) } });
        // The open fence reads the latest close facility-wide: another suite's
        // recent close (the nightly sweep's, say) must not stand in for this one's.
        const dayAgo = new Date(Date.now() - 24 * 3_600_000);
        await prisma.facilityClose.updateMany({ where: { closedAt: { gt: dayAgo } }, data: { closedAt: dayAgo } });
        closeIdFloor = (await prisma.facilityClose.aggregate({ _max: { id: true } }))._max.id ?? 0;
    });

    afterEach(async () => {
        const ids = people.map(p => p.id);
        const closes = { id: { gt: closeIdFloor } };
        await prisma.auditLog.deleteMany({ where: { tableName: 'FacilityClose', affectedEntityId: { gt: closeIdFloor } } });
        await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        await prisma.visit.updateMany({ where: { facilityClose: closes }, data: { facilityCloseId: null } });
        await prisma.facilityClose.deleteMany({ where: closes });
        await prisma.presenceEvent.deleteMany({ where: { personId: { in: ids } } });
        await prisma.visit.deleteMany({ where: { personId: { in: ids } } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId: { in: ids } } });
        await prisma.person.update({ where: { id: k.id }, data: { isKeyholder: true } });
    });

    afterAll(async () => {
        await prisma.person.deleteMany({ where: { id: { in: people.map(p => p.id) } } });
        await prisma.household.deleteMany({ where: { id: { in: people.map(p => p.householdId) } } });
    });

    const at = (msAgo: number) => new Date(Date.now() - msAgo);
    const open = (p: Person, arrivedAt: Date, extra: Partial<Visit> = {}) =>
        prisma.visit.create({ data: { personId: p.id, arrivedAt, arrivedVia: 'SCANNER', ...extra } });
    const reload = (v: Visit) => prisma.visit.findUniqueOrThrow({ where: { id: v.id } });
    const closesSince = () => prisma.facilityClose.findMany({ where: { id: { gt: closeIdFloor } }, orderBy: { id: 'asc' } });
    const replay = (cid: string, scannedAt: Date, extra: Record<string, unknown>) =>
        scan({ participantId: k.id, clientEventId: `${TAG}-${cid}`, scannedAt: scannedAt.toISOString(), replay: true, intent: 'OUT', ...extra });

    it('alone: one live scan closes past others the server records; the keyholder departs as SCANNER', async () => {
        const kv = await open(k, at(2 * HOUR));
        const mv = await open(m, at(2 * HOUR));

        const res = await scan({ participantId: k.id, intent: 'OUT', close: 'alone' });
        expect(await res.json()).toMatchObject({ type: 'checkout', facilityClosed: true });

        expect((await reload(kv)).departedVia).toBe('SCANNER');
        expect((await reload(mv)).departedVia).toBe('FACILITY_CLOSE');
        const [close] = await closesSince();
        expect(close).toMatchObject({ via: 'KIOSK', closedById: k.id });
        expect(close.executedAt).not.toBeNull();
    });

    describe('what a check-in stores in arrivedLive', () => {
        const arrival = (cid?: string, scannedAt?: Date) => scan({
            participantId: m.id,
            intent: 'IN',
            ...(cid && scannedAt ? { clientEventId: `${TAG}-${cid}`, scannedAt: scannedAt.toISOString(), replay: true, protocolVersion: 7 } : {}),
        });
        const visitOfM = () => prisma.visit.findFirstOrThrow({ where: { personId: m.id }, orderBy: { id: 'desc' } });

        it('a live badge IN stores true', async () => {
            expect(await (await arrival()).json()).toMatchObject({ type: 'checkin' });
            expect((await visitOfM()).arrivedLive).toBe(true);
        });

        it('a replayed IN stores false', async () => {
            expect(await (await arrival('live-replay', at(60_000))).json()).toMatchObject({ type: 'checkin' });
            const v = await visitOfM();
            expect(v).toMatchObject({ arrivedLive: false, departedAt: null });
        });

        it('a replayed IN fenced by a close that reached the server first stores false', async () => {
            await prisma.facilityClose.create({ data: { closedAt: at(30_000), closedById: k.id, via: 'KIOSK', executedAt: at(30_000) } });

            await arrival('live-fence', at(60_000));

            expect(await visitOfM()).toMatchObject({ arrivedLive: false, departedVia: 'FACILITY_CLOSE' });
        });
    });

    it('MC-A1: a stale "alone" replay closes at the scan time, unflagged, past others still recorded', async () => {
        const t = at(3 * HOUR);
        await open(k, at(5 * HOUR));
        const mv = await open(m, at(5 * HOUR));

        expect(await (await replay('a1', t, { close: 'alone' })).json()).toMatchObject({ facilityClosed: true });

        expect((await reload(mv)).departedAt?.getTime()).toBe(t.getTime());
        const log = await prisma.rawBadgeLog.findUniqueOrThrow({ where: { clientEventId: `${TAG}-a1` } });
        expect(log.reviewReason).toBeNull();
    });

    it('MC-A2: a queued confirm after the keyholder\'s own plain OUT closes with no visit of theirs', async () => {
        const kv = await open(k, at(5 * HOUR));
        const mv = await open(m, at(5 * HOUR));
        // Inside the replay freshness window, so the plain OUT applies as a checkout.
        const t1 = at(5 * 60_000);
        const t2 = new Date(t1.getTime() + 5000);
        await replay('a2-out', t1, {});
        expect((await reload(kv)).departedAt?.getTime()).toBe(t1.getTime());
        expect((await reload(mv)).departedAt).toBeNull();

        expect(await (await replay('a2-close', t2, { close: 'confirmed' })).json()).toMatchObject({ facilityClosed: true, visit: null });

        expect((await reload(mv)).departedAt?.getTime()).toBe(t2.getTime());
        expect(await prisma.rawBadgeLog.count({ where: { clientEventId: `${TAG}-a2-close`, reviewReason: { not: null } } })).toBe(0);
    });

    it('MC-A3: after the cron chunked a visit, every segment that began by the close is pulled back, a later one is not', async () => {
        const t = at(3 * HOUR);
        const boundary = new Date(t.getTime() + HOUR);
        const cronAt = at(10 * 60_000);
        await open(k, at(5 * HOUR), { departedAt: cronAt, departedVia: 'AUTO_CLOSE' });
        const seg1 = await open(m, at(5 * HOUR), { departedAt: boundary, departedVia: 'AUTO_CLOSE' });
        const seg2 = await open(m, boundary, { departedAt: cronAt, departedVia: 'AUTO_CLOSE' });

        expect(await (await replay('a3', t, { close: 'confirmed' })).json()).toMatchObject({ facilityClosed: true });

        expect((await reload(seg1)).departedAt?.getTime()).toBe(t.getTime());
        expect((await reload(seg2)).departedAt?.getTime()).toBe(cronAt.getTime());
    });

    it('MC-A4: a live confirm sent after a fast drain delivered the first OUT still closes', async () => {
        await open(k, at(HOUR));
        const mv = await open(m, at(HOUR));
        await replay('a4-out', at(20_000), {});

        expect(await (await scan({ participantId: k.id, intent: 'OUT', close: 'confirmed' })).json()).toMatchObject({ facilityClosed: true });
        expect((await reload(mv)).departedVia).toBe('FACILITY_CLOSE');
    });

    it('MC-B1: a close recorded but not carried out runs on the kiosk\'s deduped resend, exactly once', async () => {
        const t = at(HOUR);
        const mv = await open(m, at(2 * HOUR));
        // The scan transaction committed (badge log + close row), then the process died.
        await prisma.rawBadgeLog.create({ data: { personId: k.id, clientEventId: `${TAG}-b1`, timestamp: t } });
        await prisma.facilityClose.create({ data: { closedAt: t, closedById: k.id, via: 'KIOSK_OFFLINE', clientEventId: `${TAG}-b1`, executedAt: null } });
        expect((await reload(mv)).departedAt).toBeNull();

        expect(await (await replay('b1', t, { close: 'confirmed' })).json()).toMatchObject({ type: 'duplicate_ignored' });
        expect((await reload(mv)).departedAt?.getTime()).toBe(t.getTime());
        const [close] = await closesSince();
        expect(close.executedAt).not.toBeNull();
        const logs = await prisma.auditLog.count({ where: { tableName: 'FacilityClose', affectedEntityId: close.id } });

        await replay('b1', t, { close: 'confirmed' });
        expect(await prisma.auditLog.count({ where: { tableName: 'FacilityClose', affectedEntityId: close.id } })).toBe(logs);
    });

    it('two executors racing one recorded close sweep it once', async () => {
        await open(m, at(2 * HOUR));
        const close = await prisma.facilityClose.create({ data: { closedAt: at(HOUR), closedById: k.id, via: 'KIOSK', executedAt: null } });

        await Promise.all([executePendingCloses(), executePendingCloses()]);

        expect(await prisma.auditLog.count({ where: { tableName: 'FacilityClose', affectedEntityId: close.id } })).toBe(1);
    });


    it('MC-C2: the keyholder\'s visit tombstoned before a queued close: it still closes, the removal stands', async () => {
        const kv = await open(k, at(5 * HOUR), { deletedAt: new Date() });
        const mv = await open(m, at(5 * HOUR));
        const t = at(3 * HOUR);

        expect(await (await replay('c2', t, { close: 'confirmed' })).json()).toMatchObject({ facilityClosed: true });

        expect((await reload(mv)).departedAt?.getTime()).toBe(t.getTime());
        const removed = await reload(kv);
        expect(removed.deletedAt).not.toBeNull();
        expect(removed.departedAt).toBeNull();
    });

    it('MC-C3: a typed departure of the keyholder after t, and a keyholder backdated before t, do not stop a queued close', async () => {
        const t = at(3 * HOUR);
        await open(k, at(5 * HOUR), { departedAt: at(HOUR), departedVia: 'TYPED' });
        const k2v = await open(k2, at(4 * HOUR));
        const mv = await open(m, at(5 * HOUR));

        expect(await (await replay('c3', t, { close: 'alone' })).json()).toMatchObject({ facilityClosed: true });

        expect((await reload(k2v)).departedAt?.getTime()).toBe(t.getTime());
        expect((await reload(mv)).departedAt?.getTime()).toBe(t.getTime());
    });

    it('MC-C3: a role revoked before the queued close arrives does not stop it; the close is flagged for review', async () => {
        await open(k, at(5 * HOUR));
        const mv = await open(m, at(5 * HOUR));
        await prisma.person.update({ where: { id: k.id }, data: { isKeyholder: false } });

        expect(await (await replay('c3r', at(3 * HOUR), { close: 'confirmed' })).json()).toMatchObject({ facilityClosed: true });

        expect((await reload(mv)).departedVia).toBe('FACILITY_CLOSE');
        const log = await prisma.rawBadgeLog.findUniqueOrThrow({ where: { clientEventId: `${TAG}-c3r` } });
        expect(log.reviewReason).toBe('close_not_keyholder');
    });

    it('a live close from someone whose keys were revoked is refused: they check out, nobody else does', async () => {
        const kv = await open(k, at(HOUR));
        const mv = await open(m, at(HOUR));
        await prisma.person.update({ where: { id: k.id }, data: { isKeyholder: false } });

        const res = await scan({ participantId: k.id, intent: 'OUT', close: 'alone', clientEventId: `${TAG}-revoked-live`, protocolVersion: 6 });
        expect(await res.json()).toMatchObject({ type: 'checkout', facilityClosed: false, closeRefused: true });

        expect((await reload(kv)).departedVia).toBe('SCANNER');
        expect((await reload(mv)).departedAt).toBeNull();
        expect(await closesSince()).toHaveLength(0);
    });

    it.each([
        ['an ordinary badge', { protocolVersion: SCAN_PROTOCOL_VERSION }],
        ['a badge from an older kiosk, where the server decides the close', {}],
        ['a badge sent with a close request', { protocolVersion: SCAN_PROTOCOL_VERSION, close: 'confirmed' }],
    ])('a Board member who is not a keyholder leaves one youth behind: the second badge checks out only the Board member and does not close the building (%s)', async (_, extra) => {
        const boardVisit = await open(board, at(HOUR));
        const youthVisit = await open(youth, at(HOUR));
        const badgeOut = () => scan({ participantId: board.id, intent: 'OUT', ...extra });

        const first = await badgeOut();
        expect(first.status).toBe(400);
        expect(await first.json()).toMatchObject({ type: 'warning' });
        expect((await reload(boardVisit)).departedAt).toBeNull();
        expect((await reload(youthVisit)).departedAt).toBeNull();
        expect(await closesSince()).toHaveLength(0);

        // Age the warning past the double-read floor, so the next badge confirms it.
        await prisma.visit.update({
            where: { id: boardVisit.id },
            data: { supervisionWarnedAt: at(SUPERVISION_CONFIRM_DEADFRONT_MS + 1000) },
        });
        expect(await (await badgeOut()).json()).toMatchObject({ type: 'checkout', facilityClosed: false });

        expect(await reload(boardVisit)).toMatchObject({ departedAt: expect.any(Date), departedVia: 'SCANNER' });
        expect((await reload(youthVisit)).departedAt).toBeNull();
        expect(await closesSince()).toHaveLength(0);
    });

    it('closes apply in close-time order: an earlier close arriving late pulls a later close\'s departures back', async () => {
        const t1 = at(4 * HOUR);
        const t3 = at(2 * HOUR);
        const mv = await open(m, at(5 * HOUR));
        await prisma.facilityClose.create({ data: { closedAt: t3, closedById: k2.id, via: 'KIOSK', executedAt: null } });
        await executePendingCloses();
        expect((await reload(mv)).departedAt?.getTime()).toBe(t3.getTime());

        expect(await (await replay('order', t1, { close: 'confirmed' })).json()).toMatchObject({ facilityClosed: true });

        const v = await reload(mv);
        expect(v.departedAt?.getTime()).toBe(t1.getTime());
        expect(v.departedVia).toBe('FACILITY_CLOSE');
    });

    it('NoFalseOpen: a keyholder check-in from before a close, delivered after it ran, does not reopen the building; its queued OUT still applies', async () => {
        // Inside the replay freshness window, so both replays apply.
        const inAt = at(8 * 60_000);
        const t = at(6 * 60_000);
        const outAt = at(4 * 60_000);
        await prisma.facilityClose.create({ data: { closedAt: t, closedById: k.id, via: 'KIOSK', executedAt: null } });
        await executePendingCloses();

        await scan({ participantId: k2.id, clientEventId: `${TAG}-nfo-in`, scannedAt: inAt.toISOString(), replay: true, intent: 'IN' });
        invalidateAttendanceCache();
        const after = await getFullAttendance();
        expect(after.attendance.map(v => v.participant.id)).toContain(k2.id);
        expect(after.safety.facilityOpen).toBe(false);

        await scan({ participantId: k2.id, clientEventId: `${TAG}-nfo-out`, scannedAt: outAt.toISOString(), replay: true, intent: 'OUT' });
        const v = await prisma.visit.findFirstOrThrow({ where: { personId: k2.id } });
        expect(v.departedAt?.getTime()).toBe(outAt.getTime());
        expect(v.departedVia).toBe('SCANNER');
    });

    it('a keyholder arriving live just after the close ran reopens the building, inside the skew too', async () => {
        await prisma.facilityClose.create({ data: { closedAt: at(30_000), closedById: k.id, via: 'KIOSK', executedAt: null } });
        await executePendingCloses();
        await scan({ participantId: k2.id, intent: 'IN' });
        invalidateAttendanceCache();
        expect((await getFullAttendance()).safety.facilityOpen).toBe(true);
    });

    describe('a kiosk roster older than a check-in (rosterAsOf)', () => {
        it('live: one badge does not close; the keyholder leaves, is told who checked in, and a second badge closes', async () => {
            const kv = await open(k, at(2 * HOUR));
            const rosterAsOf = at(5 * 60_000);
            const mv = await open(m, at(2 * 60_000)); // a check-in the stale kiosk roster missed

            const res = await scan({ participantId: k.id, intent: 'OUT', close: 'alone', rosterAsOf: rosterAsOf.toISOString() });
            const body = await res.json();
            expect(body).toMatchObject({ type: 'checkout', facilityClosed: false });
            expect(body.closePrompt).toContain('Member checked in at');
            expect(body.closePrompt).toContain('Badge again to close');
            expect((await reload(kv)).departedVia).toBe('SCANNER');
            expect((await reload(mv)).departedAt).toBeNull();
            expect(await closesSince()).toHaveLength(0);
            const leave = await prisma.auditLog.findFirstOrThrow({ where: { actorId: k.id, tableName: 'Visit', affectedEntityId: kv.id } });
            expect(leave.newData).toMatchObject({ type: 'last_keyholder_choice', choice: 'leave', via: 'KIOSK', othersInside: 1 });

            const second = await scan({ participantId: k.id, intent: 'OUT', close: 'confirmed', rosterAsOf: new Date().toISOString() });
            expect(await second.json()).toMatchObject({ facilityClosed: true });
            expect((await reload(mv)).departedVia).toBe('FACILITY_CLOSE');
        });

        it('live: a roster taken after every check-in closes on one badge', async () => {
            await open(k, at(2 * HOUR));
            const mv = await open(m, at(10 * 60_000));

            const res = await scan({ participantId: k.id, intent: 'OUT', close: 'alone', rosterAsOf: at(60_000).toISOString() });
            expect(await res.json()).toMatchObject({ facilityClosed: true });
            expect((await reload(mv)).departedVia).toBe('FACILITY_CLOSE');
        });

        it('replay: the late close applies as the keyholder meant, and is flagged naming who it may have swept out', async () => {
            const t = at(30 * 60_000);
            const rosterAsOf = at(60 * 60_000);
            await open(k, at(2 * HOUR));
            const mv = await open(m, at(45 * 60_000)); // after the roster, before the close

            const res = await replay('stale', t, { close: 'alone', rosterAsOf: rosterAsOf.toISOString() });
            expect(await res.json()).toMatchObject({ facilityClosed: true });
            expect((await reload(mv)).departedAt?.getTime()).toBe(t.getTime());

            const log = await prisma.rawBadgeLog.findUniqueOrThrow({ where: { clientEventId: `${TAG}-stale` } });
            expect(log.reviewReason).toBe('close_stale_roster');
            const [close] = await closesSince();
            const note = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'FacilityClose', affectedEntityId: close.id, newData: { path: ['type'], equals: 'close_stale_roster' } } });
            expect(note.newData).toMatchObject({ rosterAsOf: rosterAsOf.toISOString(), unseen: [{ visitId: mv.id, personId: m.id }] });
        });
    });

    it('a close never departs a visit that began after it', async () => {
        const t = at(3 * HOUR);
        const later = await open(m, at(HOUR));

        await replay('later', t, { close: 'alone' });

        expect((await reload(later)).departedAt).toBeNull();
    });

    describe('lost replies, late stamps and races', () => {
        const v7 = { protocolVersion: 7 };

        it('a held one-badge close whose reply was lost closes on the resend, flagged', async () => {
            await open(k, at(2 * HOUR));
            const rosterAsOf = at(5 * 60_000).toISOString();
            const mv = await open(m, at(2 * 60_000));
            const cid = `${TAG}-held-lost`;

            const held = await scan({ participantId: k.id, intent: 'OUT', close: 'alone', rosterAsOf, clientEventId: cid, ...v7 });
            expect(await held.json()).toMatchObject({ facilityClosed: false });
            expect(await closesSince()).toHaveLength(0);

            const resent = await scan({ participantId: k.id, intent: 'OUT', close: 'alone', rosterAsOf, clientEventId: cid, scannedAt: new Date().toISOString(), replay: true, ...v7 });
            expect(await resent.json()).toMatchObject({ facilityClosed: true });
            expect((await reload(mv)).departedVia).toBe('FACILITY_CLOSE');
            const [close] = await closesSince();
            expect(close.clientEventId).toBe(cid);
            expect((await prisma.rawBadgeLog.findUniqueOrThrow({ where: { clientEventId: cid } })).reviewReason).toBe('close_stale_roster');
        });

        it('a queued OUT behind an arrival the server stamped later departs that visit, flagged', async () => {
            await open(k2, at(3 * HOUR), { departedAt: at(2 * HOUR), departedVia: 'SCANNER' });
            const outAt = at(60_000);
            // The live IN's reply was lost; the server stamped it after the OUT's kiosk time.
            await scan({ participantId: k2.id, intent: 'IN', clientEventId: `${TAG}-live-in`, ...v7 });
            const kv = await prisma.visit.findFirstOrThrow({ where: { personId: k2.id, departedAt: null } });

            const res = await scan({ participantId: k2.id, clientEventId: `${TAG}-late-in`, scannedAt: outAt.toISOString(), replay: true, intent: 'OUT', ...v7 });
            expect(await res.json()).toMatchObject({ type: 'checkout' });

            const v = await reload(kv);
            expect(v.departedAt?.getTime()).toBe(kv.arrivedAt.getTime());
            expect(v.departedVia).toBe('SCANNER');
            expect((await prisma.rawBadgeLog.findUniqueOrThrow({ where: { clientEventId: `${TAG}-late-in` } })).reviewReason).toBe('out_of_order');
        });

        it.each([
            ['with a displayed intent', { intent: 'IN' }],
            ['from a kiosk that sends none', {}],
        ])('a stalled close does not sweep a live arrival made after it was recorded, inside the skew (%s)', async (_, body) => {
            const close = await prisma.facilityClose.create({
                data: { closedAt: at(30_000), createdAt: at(30_000), closedById: k.id, via: 'KIOSK', executedAt: null },
            });

            await scan({ participantId: m.id, ...body });

            expect((await prisma.facilityClose.findUniqueOrThrow({ where: { id: close.id } })).executedAt).not.toBeNull();
            expect((await prisma.visit.findFirstOrThrow({ where: { personId: m.id } })).departedAt).toBeNull();
        });

        it('a stalled close still sweeps an arrival recorded before it with a kiosk stamp inside the skew', async () => {
            const mv = await open(m, at(10_000));
            await prisma.facilityClose.create({ data: { closedAt: at(30_000), closedById: k.id, via: 'KIOSK', executedAt: null } });

            await executePendingCloses();

            expect((await reload(mv)).departedVia).toBe('FACILITY_CLOSE');
        });

        // A badge log row just before arrivedAt is the fallback for a visit older
        // than arrivedLive; once the column is set it decides alone.
        const badgeLogBefore = (v: Visit) => prisma.rawBadgeLog.create({
            data: { personId: v.personId, timestamp: new Date(v.arrivedAt.getTime() - 1000), location: 'Front Door' },
        });

        it.each([
            ['live, no badge log: kept', true, false, null],
            ['replayed, despite a badge log just before: swept', false, true, 'FACILITY_CLOSE'],
            ['unset, a badge log just before: kept (fallback)', null, true, null],
            ['unset, no badge log: swept (fallback)', null, false, 'FACILITY_CLOSE'],
        ] as const)('a stalled close reads arrivedLive for an arrival after it was recorded, inside the skew: %s', async (_, arrivedLive, logged, departedVia) => {
            await prisma.facilityClose.create({ data: { closedAt: at(60_000), createdAt: at(30_000), closedById: k.id, via: 'KIOSK', executedAt: null } });
            const mv = await open(m, at(10_000), { arrivedLive });
            if (logged) await badgeLogBefore(mv);

            await executePendingCloses();

            expect((await reload(mv)).departedVia).toBe(departedVia);
        });

        it.each([
            ['an offline close keeps a replayed arrival 1 minute after it', 'KIOSK_OFFLINE', false, 60_000, null],
            ['an offline close departs a live arrival 1 minute after it, recorded before the close', 'KIOSK_OFFLINE', true, 60_000, 'FACILITY_CLOSE'],
            ['a live close departs a replayed arrival 1 minute after it', 'KIOSK', false, 60_000, 'FACILITY_CLOSE'],
            ['an offline close departs a replayed arrival at its time', 'KIOSK_OFFLINE', false, 0, 'FACILITY_CLOSE'],
            ['a live close departs a replayed arrival at its time', 'KIOSK', false, 0, 'FACILITY_CLOSE'],
        ] as const)('a stalled close: %s', async (_, via, arrivedLive, afterClose, departedVia) => {
            const closedAt = at(2 * 60_000);
            await prisma.facilityClose.create({ data: { closedAt, closedById: k.id, via, executedAt: null } });
            const mv = await open(m, new Date(closedAt.getTime() + afterClose), { arrivedLive });

            await executePendingCloses();

            expect((await reload(mv)).departedVia).toBe(departedVia);
        });

        it.each([
            ['replayed, despite a badge log just before: held', false, false],
            ['unset, a badge log just before: departs (fallback)', null, true],
        ] as const)('a queued OUT behind a later open visit reads its arrivedLive: %s', async (_, arrivedLive, departs) => {
            await open(k2, at(3 * HOUR), { departedAt: at(2 * HOUR), departedVia: 'SCANNER' });
            const kv = await open(k2, at(30_000), { arrivedLive });
            await badgeLogBefore(kv);

            await scan({ participantId: k2.id, clientEventId: `${TAG}-src-out`, scannedAt: at(60_000).toISOString(), replay: true, intent: 'OUT', ...v7 });

            expect((await reload(kv)).departedAt !== null).toBe(departs);
        });

        it('a keyholder re-entering within the skew of their own offline close opens a visit', async () => {
            const t = at(5 * 60_000);
            const back = new Date(t.getTime() + 60_000);
            await open(k, at(HOUR));
            expect(await (await replay('own-close', t, { close: 'confirmed', ...v7 })).json()).toMatchObject({ facilityClosed: true });

            const res = await scan({ participantId: k.id, clientEventId: `${TAG}-own-back`, scannedAt: back.toISOString(), replay: true, intent: 'IN', ...v7 });
            expect(await res.json()).toMatchObject({ type: 'checkin' });
            expect((await prisma.visit.findFirstOrThrow({ where: { personId: k.id, arrivedAt: back } })).departedAt).toBeNull();
        });
    });

    describe('correcting a close to an earlier time', () => {
        const MIN = 60_000;
        // Recorded an hour ago (23:05); corrected to 70 minutes before that (21:55).
        const recordedClose = () => prisma.facilityClose.create({
            data: { closedAt: at(HOUR), closedById: k.id, via: 'KIOSK', executedAt: new Date() },
        });
        const correct = (close: { id: number; closedAt: Date; closedById: number | null }, newTime: Date) =>
            prisma.$transaction(tx => correctCloseTime(tx, close, k.id, newTime));

        it('pulls back a nightly departure stamped between the new and old times', async () => {
            const close = await recordedClose();
            const newTime = at(HOUR + 70 * MIN);
            const mv = await open(m, at(3 * HOUR), { departedAt: at(HOUR + 5 * MIN), departedVia: 'AUTO_CLOSE' });

            await correct(close, newTime);

            expect(await reload(mv)).toMatchObject({ departedAt: newTime, departedVia: 'FACILITY_CLOSE', facilityCloseId: close.id });
            const log = await prisma.auditLog.findFirstOrThrow({
                where: { tableName: 'FacilityClose', affectedEntityId: close.id, secondaryAffectedEntity: mv.id },
            });
            expect(log.newData).toMatchObject({ via: 'WEB_CORRECTION', moved: true, departedVia: 'FACILITY_CLOSE' });
        });

        it('leaves a typed departure, and a visit that began after the new time', async () => {
            const close = await recordedClose();
            const newTime = at(HOUR + 70 * MIN);
            const typed = await open(m, at(3 * HOUR), { departedAt: at(HOUR + 5 * MIN), departedVia: 'TYPED' });
            const late = await open(k2, at(HOUR + 30 * MIN), { departedAt: at(HOUR), departedVia: 'FACILITY_CLOSE', facilityCloseId: close.id });

            await correct(close, newTime);

            expect(await reload(typed)).toMatchObject({ departedAt: typed.departedAt, departedVia: 'TYPED' });
            expect(await reload(late)).toMatchObject({ departedAt: late.departedAt, departedVia: 'FACILITY_CLOSE' });
        });

        it('moves nobody when corrected to a later time', async () => {
            const close = await recordedClose();
            const mv = await open(m, at(3 * HOUR), { departedAt: at(HOUR - 5 * MIN), departedVia: 'AUTO_CLOSE' });

            await correct(close, at(HOUR - 10 * MIN));

            expect(await reload(mv)).toMatchObject({ departedAt: mv.departedAt, departedVia: 'AUTO_CLOSE', facilityCloseId: null });
        });
    });
});
