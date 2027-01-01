/**
 * @jest-environment node
 */
/**
 * Integration tests for localization settings (PUT /api/admin/settings/localization):
 * persistence + audit logging. Deny-path authz is covered by the authz drift guard;
 * here we keep auth assertions minimal and focus on audit + persistence.
 */

import { GET, PUT } from '@/app/api/admin/settings/localization/route';
import { normalizeAuditData } from '@/lib/auditPayload';
import { APP_SETTINGS_DEFAULTS, getAppSettings } from '@/lib/appSettings';
import prisma from '@/lib/prisma';
import { getServerSession } from 'next-auth/next';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

function asAdmin(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: true } });
}
function asUser(id: number) {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false } });
}
function jsonReq(body?: unknown, method = 'PUT') {
    return new Request('http://localhost:4000/api/admin/settings/localization', {
        method,
        ...(body ? { body: JSON.stringify(body) } : {}),
    }) as never;
}

describe('Localization settings API', () => {
    let adminId: number, plainId: number;
    let prevSettings: { timezone: string; locale: string } | null = null;

    beforeAll(async () => {
        const existing = await prisma.appSettings.findUnique({ where: { id: 1 } });
        prevSettings = existing ? { timezone: existing.timezone, locale: existing.locale } : null;

        adminId = (await fixtureClient.person.create({
            data: { email: 'admin-loc-test@example.com', name: 'Loc Admin', isSysadmin: true, isHouseholdLead: true, household: { create: { name: "Test HH" } } },
        })).id;
        plainId = (await fixtureClient.person.create({
            data: { email: 'plain-loc-test@example.com', name: 'Loc Plain', householdId: await householdWithLead(fixtureClient, { name: "Test HH" }) },
        })).id;
    });

    afterAll(async () => {
        await prisma.auditLog.deleteMany({ where: { actorId: { in: [adminId, plainId] } } });
        const hhIds = (await prisma.person.findMany({
            where: { id: { in: [adminId, plainId] } }, select: { householdId: true },
        })).map((p) => p.householdId);
        await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { id: { in: [adminId, plainId] } } } } } });
        await prisma.household.deleteMany({ where: { id: { in: hhIds } } });
        // Restore the singleton so other suites see the original values. When NO
        // row existed before this suite (every fresh per-worker CI database),
        // restoring means DELETING the row this suite's PUTs created — leaving it
        // would leak America/New_York to whatever suite shares the worker next
        // (the intermittent eventsAPI 13:00-vs-12:00 failures in the merge queue).
        if (prevSettings) await prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, ...prevSettings }, update: prevSettings });
        else await prisma.appSettings.deleteMany({ where: { id: 1 } });
        await prisma.$disconnect();
    });

    it('rejects anon (401) and non-admin (403)', async () => {
        (getServerSession as jest.Mock).mockResolvedValue(null);
        expect((await PUT(jsonReq({ timezone: 'America/New_York' }))).status).toBe(401);

        asUser(plainId);
        expect((await PUT(jsonReq({ timezone: 'America/New_York' }))).status).toBe(403);
    });

    it('reads the defaults without creating the row, and the first save creates it', async () => {
        asAdmin(adminId);
        await prisma.appSettings.deleteMany({ where: { id: 1 } });

        const res = await GET(jsonReq(undefined, 'GET'));
        expect(res.status).toBe(200);
        expect((await res.json()).settings).toMatchObject(APP_SETTINGS_DEFAULTS);
        expect(await getAppSettings()).toEqual({ timezone: APP_SETTINGS_DEFAULTS.timezone, locale: APP_SETTINGS_DEFAULTS.locale });
        expect(await prisma.appSettings.count()).toBe(0);

        expect((await PUT(jsonReq({ locale: 'en-GB' }))).status).toBe(200);
        expect(await prisma.appSettings.findUnique({ where: { id: 1 } })).toMatchObject({ ...APP_SETTINGS_DEFAULTS, locale: 'en-GB' });
        await prisma.auditLog.deleteMany({ where: { actorId: adminId, tableName: 'AppSettings' } });
    });

    it('persists the update and writes one audit row', async () => {
        asAdmin(adminId);
        const res = await PUT(jsonReq({ timezone: 'America/New_York', locale: 'es-ES' }));
        expect(res.status).toBe(200);
        const { settings } = await res.json();
        expect(settings.timezone).toBe('America/New_York');
        expect(settings.locale).toBe('es-ES');

        // Persisted to the singleton.
        const row = await prisma.appSettings.findUnique({ where: { id: 1 } });
        expect(row?.timezone).toBe('America/New_York');
        expect(row?.locale).toBe('es-ES');

        // Exactly one audit row, with actor/action and the new values in newData.
        const logs = await prisma.auditLog.findMany({ where: { actorId: adminId, tableName: 'AppSettings' } });
        expect(logs.length).toBe(1);
        expect(logs[0].action).toBe('EDIT');
        expect(logs[0].affectedEntityId).toBe(1);
        // Route records the after-image in newData (it does not capture oldData).
        expect(normalizeAuditData(logs[0].newData)).toEqual({ timezone: 'America/New_York', locale: 'es-ES' });
        expect(logs[0].oldData).toBeNull();
    });

    it.each([
        ['a request with no body', undefined, 'Invalid JSON'],
        ['a timezone that does not exist, beside a good locale', { timezone: 'Mars/Base', locale: 'en-GB' }, 'timezone must be a valid IANA timezone'],
        ['a malformed locale, beside a good timezone', { timezone: 'America/Chicago', locale: 'en_US' }, 'locale must be a valid BCP-47 locale'],
        ['a non-canonical locale, beside a good timezone', { timezone: 'America/Chicago', locale: 'en-us' }, 'locale must be a valid BCP-47 locale'],
    ])('refuses %s and keeps the saved settings', async (_label, body, error) => {
        asAdmin(adminId);
        const saved = await prisma.appSettings.findUnique({ where: { id: 1 } });
        const audits = () => prisma.auditLog.count({ where: { actorId: adminId, tableName: 'AppSettings' } });
        const auditsBefore = await audits();

        const res = await PUT(jsonReq(body));

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error });
        expect(await prisma.appSettings.findUnique({ where: { id: 1 } })).toEqual(saved);
        expect(await audits()).toBe(auditsBefore);
    });
});
