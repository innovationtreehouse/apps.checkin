/**
 * @jest-environment node
 */
/**
 * Integration tests for POST /api/scan that exercise the REAL check-in /
 * check-out logic in lib/attendance/ against a live database.
 *
 * scanRoute.test.ts mocks processCheckin/processCheckout away,
 * so the facility-open gate, visit creation, the check-in→check-out transition,
 * and the debounce all went untested. These tests close that gap. Authentication
 * is mocked to a kiosk identity so the focus stays on the scan state machine.
 */
import { POST } from '@/app/api/scan/route';
import prisma from '@/lib/prisma';
import { authenticateRequest } from '@/lib/auth';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';

jest.mock('@/lib/auth', () => ({
    authenticateRequest: jest.fn(),
}));

// Keep notification side effects out of the DB assertions.
jest.mock('@/lib/notifications', () => ({
    sendCheckinNotifications: jest.fn().mockResolvedValue(undefined),
    sendNotification: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/logger', () => ({
    logBackendError: jest.fn(),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const TAG = 'scan-checkin-test';

function scanReq(participantId: unknown) {
    return new Request('http://localhost/api/scan', {
        method: 'POST',
        body: JSON.stringify({ participantId }),
    }) as unknown as import('next/server').NextRequest;
}

describe('POST /api/scan — real check-in/out logic', () => {
    let keyholderId: number;
    let normalId: number;
    let keyholderHouseholdId: number;
    let normalHouseholdId: number;

    beforeAll(async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });

        const isKeyholder = await fixtureClient.person.create({
            data: {
                name: 'Keyholder Scan',
                email: `isKeyholder-${TAG}@example.com`,
                isKeyholder: true,
                isHouseholdLead: true,
                household: { create: { name: "Test HH" } },
            },
        });
        keyholderId = isKeyholder.id;
        keyholderHouseholdId = isKeyholder.householdId;

        const normal = await fixtureClient.person.create({
            data: {
                name: 'Normal Scan',
                email: `normal-${TAG}@example.com`,
                isHouseholdLead: true,
                household: { create: { name: "Test HH" } },
            },
        });
        normalId = normal.id;
        normalHouseholdId = normal.householdId;
    });

    afterEach(async () => {
        // Reset facility state between cases so each test controls who is present.
        await prisma.visit.deleteMany({ where: { personId: { in: [keyholderId, normalId] } } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId: { in: [keyholderId, normalId] } } });
    });

    afterAll(async () => {
        await prisma.visit.deleteMany({ where: { personId: { in: [keyholderId, normalId] } } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId: { in: [keyholderId, normalId] } } });
        await prisma.person.deleteMany({ where: { id: { in: [keyholderId, normalId] } } });
        await prisma.household.deleteMany({ where: { id: { in: [keyholderHouseholdId, normalHouseholdId] } } });
    });

    it('checks in a non-keyholder kiosk scan with no keyholder present', async () => {
        const res = await POST(scanReq(normalId));
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.type).toBe('checkin');

        const visits = await prisma.visit.count({ where: { personId: normalId, departedAt: null } });
        expect(visits).toBe(1);
        const badge = await prisma.rawBadgeLog.findFirst({
            where: { personId: normalId },
            orderBy: { timestamp: 'desc' },
        });
        expect(badge?.reviewReason).toBeNull();
        await prisma.visit.deleteMany({ where: { personId: normalId } });
    });

    it('lets a isKeyholder check in (opening the facility) and creates an open visit', async () => {
        const res = await POST(scanReq(keyholderId));
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.type).toBe('checkin');

        const visit = await prisma.visit.findFirst({ where: { personId: keyholderId } });
        expect(visit).not.toBeNull();
        expect(visit?.departedAt).toBeNull();
    });

    it('orders check-in then check-out on a second scan: arrivedAt set first, departedAt after', async () => {
        // Seed an open isKeyholder visit so the facility is open for the normal user.
        await prisma.visit.create({ data: { personId: keyholderId, arrivedAt: new Date() } });

        // First scan → check-in.
        const checkinRes = await POST(scanReq(normalId));
        expect(checkinRes.status).toBe(200);
        expect((await checkinRes.json()).type).toBe('checkin');

        const openVisit = await prisma.visit.findFirst({
            where: { personId: normalId, departedAt: null },
        });
        expect(openVisit).not.toBeNull();
        expect(openVisit?.arrivedAt).toBeInstanceOf(Date);

        // Backdate the badge event so the second scan is past the 3s debounce window.
        await prisma.rawBadgeLog.updateMany({
            where: { personId: normalId },
            data: { timestamp: new Date(Date.now() - 5000) },
        });

        // Second scan → check-out.
        const checkoutRes = await POST(scanReq(normalId));
        expect(checkoutRes.status).toBe(200);
        expect((await checkoutRes.json()).type).toBe('checkout');

        const closedVisit = await prisma.visit.findFirst({
            where: { personId: normalId },
            orderBy: { arrivedAt: 'desc' },
        });
        expect(closedVisit?.departedAt).toBeInstanceOf(Date);
        // Ordering invariant: departure never precedes arrival.
        expect(closedVisit!.departedAt!.getTime()).toBeGreaterThanOrEqual(closedVisit!.arrivedAt.getTime());
    });

    it('silently debounces a repeated scan within 3 seconds (no second visit)', async () => {
        await prisma.visit.create({ data: { personId: keyholderId, arrivedAt: new Date() } });

        const first = await POST(scanReq(normalId));
        expect((await first.json()).type).toBe('checkin');

        const second = await POST(scanReq(normalId));
        expect(second.status).toBe(200);
        const json = await second.json();
        expect(json.type).toBe('ignored_debounce');

        // The debounced scan must NOT have flipped the open visit to checked-out.
        const open = await prisma.visit.count({ where: { personId: normalId, departedAt: null } });
        expect(open).toBe(1);
    });

    it('returns 404 for an unknown participant id', async () => {
        const res = await POST(scanReq(99999999));
        expect(res.status).toBe(404);
        const json = await res.json();
        expect(json.error).toMatch(/not found/i);
    });
});

// A badge is never refused at the door: membership and emergency-contact gaps
// are the Board's to chase, not the kiosk's.
describe('POST /api/scan — household standing never refuses a badge', () => {
    let lapsedId: number;
    let contactlessId: number;
    let householdIds: number[] = [];

    async function memberHousehold(name: string, paidYear: number) {
        const person = await fixtureClient.person.create({
            data: {
                name,
                email: `${name.toLowerCase().replace(/\s+/g, '-')}-${TAG}@example.com`,
                isHouseholdLead: true,
                household: { create: { name: `${name} HH ${TAG}` } },
            },
        });
        const membership = await fixtureClient.orgMembership.create({
            data: { memberSince: new Date("2026-01-01"), householdId: person.householdId, status: 'ACTIVE' },
        });
        await fixtureClient.orgMembershipProcess.create({
            data: {
                orgMembershipId: membership.id,
                kind: 'RENEWAL',
                ...applicationTracks('RENEWAL', 'ACTIVE'),
                membershipYear: paidYear,
                appliesToYear: paidYear,
                paidAt: new Date(Date.UTC(paidYear, 8, 1)),
            },
        });
        householdIds.push(person.householdId);
        return person;
    }

    beforeAll(async () => {
        (authenticateRequest as jest.Mock).mockResolvedValue({ type: 'kiosk' });

        lapsedId = (await memberHousehold('Lapsed Scan', 2020)).id;

        const contactless = await memberHousehold('Contactless Scan', new Date().getUTCFullYear());
        contactlessId = contactless.id;
        // Its only contact collides with a household member, so it is invalid.
        await prisma.emergencyContact.create({
            data: {
                householdId: contactless.householdId,
                name: 'Contactless Scan',
                phone: '555-0100',
                phoneDigits: '5550100',
                conflictParticipantId: contactless.id,
                conflictedAt: new Date(),
            },
        });
    });

    afterAll(async () => {
        const personIds = [lapsedId, contactlessId];
        await prisma.visit.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId: { in: personIds } } });
        await deleteProcessesWithDependents(fixtureClient, { where: { orgMembership: { householdId: { in: householdIds } } } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
        await prisma.emergencyContact.deleteMany({ where: { householdId: { in: householdIds } } });
        await prisma.person.deleteMany({ where: { id: { in: personIds } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
        householdIds = [];
    });

    async function expectCheckin(personId: number) {
        const res = await POST(scanReq(personId));
        expect(res.status).toBe(200);
        expect((await res.json()).type).toBe('checkin');
        expect(await prisma.visit.count({ where: { personId, departedAt: null } })).toBe(1);
    }

    it('opens a visit for a person whose household membership has lapsed', async () => {
        await expectCheckin(lapsedId);
    });

    it('opens a visit for a member whose household has no valid emergency contact', async () => {
        await expectCheckin(contactlessId);
    });
});
