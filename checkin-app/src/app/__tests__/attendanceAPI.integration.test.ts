/**
 * @jest-environment node
 */
/**
 * Integration Tests for General Attendance API
 * Tests GET /api/attendance
 */

import { GET } from '@/app/api/attendance/route';
import prisma from '@/lib/prisma';
import { getServerSession } from 'next-auth/next';
import * as verifyKiosk from '@/lib/verify-kiosk';
import { ORG_DOMAIN } from '@/lib/config';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { householdWithLead } from '@/test-helpers/householdLead';

// Mock Kiosk util
jest.mock('@/lib/verify-kiosk', () => ({
    getKioskPublicKeys: jest.fn(),
    verifyKioskSignature: jest.fn()
}));

// Mock NextAuth
jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));
describe('General Attendance API Integration Tests', () => {
    let adminId: number;
    let commonId: number;
    let householdChildId: number;

    beforeAll(async () => {
        // Clean up any leaked state
        const existingUsers = await prisma.person.findMany({
            where: { email: { contains: 'attend-api-test' } },
            select: { id: true }
        });
        const existingUserIds = existingUsers.map(u => u.id);
        
        await prisma.visit.deleteMany({
            where: { personId: { in: existingUserIds } }
        });

        await prisma.auditLog.deleteMany({
            where: { actorId: { in: existingUserIds } }
        });

        // Capture households before participants are removed (RESTRICT requires
        // participants to be deleted before their household).
        const existingHouseholdIds = (await prisma.person.findMany({
            where: { id: { in: existingUserIds } },
            select: { householdId: true }
        })).map(p => p.householdId);

        await prisma.person.deleteMany({
            where: { household: { householdMembers: { some: { id: { in: existingUserIds } } } } }
        });

        await prisma.household.deleteMany({
            where: { id: { in: existingHouseholdIds } }
        });

        // Create Admin
        const admin = await fixtureClient.person.create({
            data: { email: 'admin-attend-api-test@example.com', name: 'Admin', isSysadmin: true, householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) }
        });
        adminId = admin.id;

        // Create Common User
        const commonUser = await fixtureClient.person.create({
            data: { email: 'common-attend-api-test@example.com', name: 'Common', isHouseholdLead: true, household: { create: { name: "Test HH" } } }
        });
        commonId = commonUser.id;

        // Create Household

        const householdChild = await fixtureClient.person.create({
            data: { 
                email: 'child-attend-api-test@example.com', 
                name: 'Household Child',
                householdId: await householdWithLead(fixtureClient, { name: 'Attend API Household Test' })
            }
        });
        householdChildId = householdChild.id;

        // Create initial active visits
        await prisma.visit.create({
            data: { personId: commonId, arrivedAt: new Date() }
        });

        await prisma.visit.create({
            data: { personId: householdChildId, arrivedAt: new Date() }
        });
    });

    afterAll(async () => {
        const existingUserIds = [adminId, commonId, householdChildId].filter(id => id !== undefined);

        if (existingUserIds.length > 0) {
            await prisma.visit.deleteMany({
                where: { personId: { in: existingUserIds } }
            });

            // RESTRICT: delete participants before their households.
            const existingHouseholdIds = (await prisma.person.findMany({
                where: { id: { in: existingUserIds } },
                select: { householdId: true }
            })).map(p => p.householdId);

            await prisma.person.deleteMany({
                where: { household: { householdMembers: { some: { id: { in: existingUserIds } } } } }
            });
            await prisma.household.deleteMany({
                where: { id: { in: existingHouseholdIds } }
            });
        }
    });

    describe('GET /api/attendance', () => {
        it('shows a change made to a present person directly in the database on the next read', async () => {
            (verifyKiosk.getKioskPublicKeys as jest.Mock).mockReturnValue([Buffer.from('mock-public-key')]);
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });
            const row = async () => {
                const res = await GET(new Request('http://localhost:4000/api/attendance') as unknown as import("next/server").NextRequest) as Response;
                const { attendance } = await res.json() as { attendance: { participant: { id: number; name: string } }[] };
                return attendance.find((v) => v.participant.id === commonId)?.participant.name;
            };
            expect(await row()).toBe('Common');
            try {
                await prisma.person.update({ where: { id: commonId }, data: { name: 'Renamed' } });
                expect(await row()).toBe('Renamed');
            } finally {
                await prisma.person.update({ where: { id: commonId }, data: { name: 'Common' } });
            }
        });

        it('should return 401 Unauthorized without session or Kiosk Signature when Kiosk checking is strict', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);
             
             // Mock Kiosk setup enforcing signatures
             (verifyKiosk.getKioskPublicKeys as jest.Mock).mockReturnValue([Buffer.from('mock-public-key')]);

             const req = new Request(`http://localhost:4000/api/attendance`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest) as Response;
             expect(res.status).toBe(401);
             
             jest.restoreAllMocks();
        });

        it('should reject invalid Kiosk signatures', async () => {
             (getServerSession as jest.Mock).mockResolvedValue(null);
             
             (verifyKiosk.getKioskPublicKeys as jest.Mock).mockReturnValue([Buffer.from('mock-public-key')]);
             (verifyKiosk.verifyKioskSignature as jest.Mock).mockReturnValue({ ok: false, status: 403, error: 'Invalid signature' });

             const req = new Request(`http://localhost:4000/api/attendance`, { 
                 method: 'GET',
                 headers: new Headers({
                     'x-kiosk-signature': 'bad-signature',
                     'x-kiosk-timestamp': Date.now().toString()
                 })
             });
             const res = await GET(req as unknown as import("next/server").NextRequest) as Response;
             expect(res.status).toBe(403);
             
             jest.restoreAllMocks();
        });

        it('should fetch active visits with an authenticated admin session', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const req = new Request(`http://localhost:4000/api/attendance`, { method: 'GET' });
             const res = await GET(req as unknown as import("next/server").NextRequest) as Response;
             expect(res.status).toBe(200);
             
             const data = await res.json();
             expect(data.access).toBe('full');
             expect(data.counts).toBeDefined();
             expect(data.counts.total).toBeGreaterThanOrEqual(2);
             // email is deliberately not returned on this route (PII minimization) —
             // assert on name, the field the response actually carries.
             const names = data.attendance.map((v: { participant: { name: string } }) => v.participant.name);
             expect(names).toContain('Common');
             expect(names).toContain('Household Child');
        });

        it('carries the parked-scan review count in counts.needReview (corner count)', async () => {
             (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

             const before = await (async () => {
                 const req = new Request(`http://localhost:4000/api/attendance`, { method: 'GET' });
                 const res = await GET(req as unknown as import("next/server").NextRequest) as Response;
                 return (await res.json()).counts.needReview as number;
             })();

             const parked = await prisma.rawBadgeLog.create({
                 data: { personId: adminId, reviewReason: 'facility_closed' },
             });
             const dismissed = await prisma.rawBadgeLog.create({
                 data: { personId: adminId, reviewReason: 'stale_replay', reviewedAt: new Date(), reviewedBy: adminId },
             });
             try {
                 const req = new Request(`http://localhost:4000/api/attendance`, { method: 'GET' });
                 const res = await GET(req as unknown as import("next/server").NextRequest) as Response;
                 const data = await res.json();
                 // Only the un-reviewed parked row moves the count.
                 expect(data.counts.needReview).toBe(before + 1);
             } finally {
                 await prisma.rawBadgeLog.deleteMany({ where: { id: { in: [parked.id, dismissed.id] } } });
             }
        });
    });

    // ── ops-stg ACCESS GATE ─────────────────────────────────────────────────────
    // This route re-verifies kiosk auth DIRECTLY via verifyKioskSignature rather
    // than through authenticateRequest — the one place that happens outside the
    // chokepoint. Without the explicit gate check ahead of that branch, a caller
    // presenting a VALID kiosk signature would still set isKiosk=true, reach
    // isAdmin, and get the full roster + safety data even after the ops-stg gate
    // rejected the caller's session.
    describe('GET /api/attendance — ops-stg access gate', () => {
        const CHECKIN_ENV_BEFORE = process.env.CHECKIN_ENV;

        beforeEach(() => {
            process.env.CHECKIN_ENV = 'stg';
        });

        afterAll(() => {
            if (CHECKIN_ENV_BEFORE === undefined) delete process.env.CHECKIN_ENV;
            else process.env.CHECKIN_ENV = CHECKIN_ENV_BEFORE;
        });

        it('DENIES a caller presenting a VALID kiosk signature', async () => {
            (getServerSession as jest.Mock).mockResolvedValue(null);
            (verifyKiosk.getKioskPublicKeys as jest.Mock).mockReturnValue([Buffer.from('mock-public-key')]);
            (verifyKiosk.verifyKioskSignature as jest.Mock).mockReturnValue({ ok: true });

            const req = new Request(`http://localhost:4000/api/attendance`, {
                method: 'GET',
                headers: new Headers({
                    'x-kiosk-signature': 'sig',
                    'x-kiosk-timestamp': Date.now().toString(),
                }),
            });
            const res = await GET(req as unknown as import("next/server").NextRequest) as Response;

            expect(res.status).toBe(401);
            const data = await res.json();
            expect(data.attendance).toBeUndefined();
            expect(data.safety).toBeUndefined();
        });

        it('DENIES a plain anonymous caller (no session, no kiosk headers)', async () => {
            (getServerSession as jest.Mock).mockResolvedValue(null);
            (verifyKiosk.getKioskPublicKeys as jest.Mock).mockReturnValue([]);

            const req = new Request(`http://localhost:4000/api/attendance`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest) as Response;

            expect(res.status).toBe(401);
        });

        it('ALLOWS an authenticated admin who is ALSO a verified org member', async () => {
            // isSysadmin alone does NOT bypass the staging gate — only a verified
            // innovationtreehouse.org member or canAccessStaging does (see
            // isStagingAccessAllowed). Both claims must be on the mocked session.
            (getServerSession as jest.Mock).mockResolvedValue({
                user: { id: adminId, isSysadmin: true, hd: ORG_DOMAIN, emailVerified: true },
            });

            const req = new Request(`http://localhost:4000/api/attendance`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest) as Response;

            expect(res.status).toBe(200);
        });

        it('DENIES an authenticated admin who is NOT a verified org member and has no canAccessStaging flag', async () => {
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adminId, isSysadmin: true } });

            const req = new Request(`http://localhost:4000/api/attendance`, { method: 'GET' });
            const res = await GET(req as unknown as import("next/server").NextRequest) as Response;

            expect(res.status).toBe(401);
        });

        it('is inert outside staging: the SAME valid-kiosk-signature request that was denied above succeeds once CHECKIN_ENV is not stg', async () => {
            process.env.CHECKIN_ENV = 'prod';
            (getServerSession as jest.Mock).mockResolvedValue(null);
            (verifyKiosk.getKioskPublicKeys as jest.Mock).mockReturnValue([Buffer.from('mock-public-key')]);
            (verifyKiosk.verifyKioskSignature as jest.Mock).mockReturnValue({ ok: true });

            const req = new Request(`http://localhost:4000/api/attendance`, {
                method: 'GET',
                headers: new Headers({
                    'x-kiosk-signature': 'sig',
                    'x-kiosk-timestamp': Date.now().toString(),
                }),
            });
            const res = await GET(req as unknown as import("next/server").NextRequest) as Response;

            expect(res.status).toBe(200);
        });
    });
});
