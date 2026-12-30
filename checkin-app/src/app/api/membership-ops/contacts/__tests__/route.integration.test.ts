/**
 * @jest-environment node
 */
/**
 * Integration tests for POST /api/membership-ops/contacts — the board
 * email-only account-creation endpoint. Real Postgres, INTEGRATION_DB=1.
 *
 * Covers: the happy path (household + lead created via the shared
 * createParticipantWithHousehold builder, matches the unclaimed-households
 * surface, writes a CREATE audit row), the owner-named 409 (the dup check MUST normalize before the lookup or a
 * case-variant slips past to a 500 on the @unique constraint), the deliberate
 * sysadmin exclusion (403 — NOT a bug), operations admission (ops clears
 * this same endpoint), the standard
 * anon/plain negative-authz pair, and two adds of one address at the same moment.
 */
import { POST } from '@/app/api/membership-ops/contacts/route';
import prisma from '@/lib/prisma';
import { SAME_NAME_CODE } from '@checkin/component-kit/sameName';
import { getServerSession } from 'next-auth/next';
import { auditJson, expectAuditRow } from '@/test-helpers/expectAuditRow';
import { UNCLAIMED_HOUSEHOLD_WHERE } from '@/lib/household/filters';
import { canonicalizeEmail } from '@/lib/emailNormalize';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { sendEmail } from '@/lib/email';
import { Client } from 'pg';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ ...jest.requireActual('@/lib/email'), sendEmail: jest.fn().mockResolvedValue(true) }));
// The route imports the real createParticipantWithHousehold from auth-options,
// which reads these secrets when it loads.
jest.mock('@/lib/config', () => {
    const actual = jest.requireActual('@/lib/config');
    return {
        __esModule: true,
        ...actual,
        config: {
            ...actual.config,
            nextAuthSecret: jest.fn(() => 'test-secret'),
            googleClientId: jest.fn(() => 'gid'),
            googleClientSecret: jest.fn(() => 'gsecret'),
        },
    };
});

// Two tags, two lifetimes (mirrors adminParticipants.integration.test.ts):
// PERSISTENT_TAG fixtures (the actors + the duplicate-email owner) are created
// once in beforeAll and must survive every test; CREATED_TAG is what individual
// tests create via POST, swept after each test without touching the actors.
const PERSISTENT_TAG = 'contacts-persistent-test';
const CREATED_TAG = 'contacts-created-test';

async function wipeByEmailContains(substr: string) {
    const rows = await prisma.person.findMany({ where: { email: { contains: substr } }, select: { householdId: true } });
    const householdIds = [...new Set(rows.map((r) => r.householdId).filter((id): id is number => id != null))];
    await prisma.person.deleteMany({ where: { email: { contains: substr } } });
    if (householdIds.length) {
        await prisma.household.deleteMany({ where: { id: { in: householdIds }, householdMembers: { none: {} } } });
    }
}

function asSession(user: Record<string, unknown> | null) {
    (getServerSession as jest.Mock).mockResolvedValue(user ? { user } : null);
}

// authenticateRequest only reads headers/url/method; the route under test reads
// req.json(). A plain polyfilled Request covers both — `as never` sidesteps the
// handler's NextRequest typing, same convention as authzRoleRejection.integration.test.ts.
function nreq(url: string, method = 'POST', body?: unknown) {
    return new Request(url, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }) as never;
}

/** Runs `act` while Person takes no writes, and lets them through once two backends wait to write. */
async function withTwoWritersWaiting<T>(act: () => Promise<T>): Promise<T> {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE "Person" IN SHARE MODE');
        const result = act();
        result.catch(() => {});
        for (let i = 0; ; i++) {
            // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
            await holder.query('SELECT pg_stat_clear_snapshot()');
            const { rows } = await holder.query<{ blocked: number }>(
                `SELECT count(*)::int AS blocked FROM pg_stat_activity
                 WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
            );
            if (rows[0].blocked >= 2) break;
            if (i === 60) throw new Error('Never saw two backends waiting on a lock.');
            await new Promise((r) => setTimeout(r, 50));
        }
        await holder.query('COMMIT');
        return await result;
    } finally {
        await holder.end();
    }
}

describe('POST /api/membership-ops/contacts', () => {
    let boardId: number;
    let sysadminId: number;
    let opsId: number;
    let plainId: number;
    let plainHh: number;
    let ownerEmail: string;

    beforeAll(async () => {
        await wipeByEmailContains(PERSISTENT_TAG);

        const boardHh = await prisma.household.create({ data: { name: `Board HH ${PERSISTENT_TAG}` } });
        boardId = (await fixtureClient.person.create({
            data: { name: 'Board Actor', email: `board-${PERSISTENT_TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, householdId: boardHh.id },
        })).id;

        const sysadminHh = await householdWithLead(fixtureClient, { name: `Sysadmin HH ${PERSISTENT_TAG}` }, { email: `sysadmin-lead-${PERSISTENT_TAG}@example.com` });
        sysadminId = (await fixtureClient.person.create({
            data: { name: 'Sysadmin Actor', email: `sysadmin-${PERSISTENT_TAG}@example.com`, isSysadmin: true, householdId: sysadminHh },
        })).id;

        const opsHh = await prisma.household.create({ data: { name: `Ops HH ${PERSISTENT_TAG}` } });
        opsId = (await fixtureClient.person.create({
            data: { name: 'Ops Actor', email: `ops-${PERSISTENT_TAG}@example.com`, isHouseholdLead: true, householdId: opsHh.id },
        })).id;

        plainHh = await householdWithLead(fixtureClient, { name: `Plain HH ${PERSISTENT_TAG}` }, { email: `plain-lead-${PERSISTENT_TAG}@example.com` });
        plainId = (await fixtureClient.person.create({
            data: { name: 'Plain Actor', email: `plain-${PERSISTENT_TAG}@example.com`, householdId: plainHh },
        })).id;

        // Duplicate-email owner for the 409 tests. Stored lowercase (write-time
        // normalization); the case-variant test uppercases this same address.
        ownerEmail = `jane-${PERSISTENT_TAG}@example.com`;
        const ownerHh = await prisma.household.create({ data: { name: `Owner HH ${PERSISTENT_TAG}` } });
        await fixtureClient.person.create({ data: { name: 'Jane Doe', email: ownerEmail, isHouseholdLead: true, householdId: ownerHh.id } });
    });

    afterAll(async () => {
        await wipeByEmailContains(PERSISTENT_TAG);
        await prisma.$disconnect();
    });

    afterEach(() => wipeByEmailContains(CREATED_TAG));

    it('creates a household + lead for a board actor, normalizes the email, matches the unclaimed-households surface, and writes a CREATE audit row', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const email = `Ada-${CREATED_TAG}@Example.com`;

        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Ada Lovelace', email }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.success).toBe(true);

        const created = await prisma.person.findUnique({ where: { id: data.participant.id } });
        expect(created?.email).toBe(email.toLowerCase());
        expect(created?.isHouseholdLead).toBe(true);
        expect(created?.dateOfBirth).toBeNull();
        expect(created?.googleId).toBeNull();

        const household = await prisma.household.findUnique({ where: { id: created!.householdId! } });
        expect(household?.name).toBe('Ada Lovelace');

        // Pin the route's serialized response shape, not just the DB rows above —
        // every assertion before this line still passes if the route's nested
        // `include: { household: { include: { householdMembers } } }` becomes
        // a bare `include: { household: true }`; the RTL mock is hand-maintained
        // and can't catch that either.
        expect(data.participant.household.householdMembers).toHaveLength(1);
        expect(data.participant.household.householdMembers[0]).toMatchObject({
            id: created!.id,
            name: 'Ada Lovelace',
            email: email.toLowerCase(),
        });

        // The board's unclaimed-households surface (and the nav todo-count badge)
        // share this predicate — a shell with an emailed, unclaimed lead must match
        // it with zero new wiring.
        const matches = await prisma.household.findFirst({
            where: { id: household!.id, ...UNCLAIMED_HOUSEHOLD_WHERE },
        });
        expect(matches).not.toBeNull();

        const log = await expectAuditRow(prisma, {
            action: 'CREATE',
            tableName: 'Person',
            affectedEntityId: created!.id,
            secondaryAffectedEntity: created!.householdId!,
        });
        expect(log.actorId).toBe(boardId);
    });

    it("names the staff member when the new contact's address was someone's mail alias", async () => {
        asSession({ id: opsId, isOperations: true });
        const address = `alias-${CREATED_TAG}@example.com`;
        const alias = await prisma.personMailAlias.create({ data: { personId: plainId, address, canonicalKey: canonicalizeEmail(address), addedById: plainId } });

        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Alias Contact', email: address }));
        expect(res.status).toBe(200);

        expect(await prisma.personMailAlias.findUnique({ where: { id: alias.id } })).toBeNull();
        const log = await expectAuditRow(prisma, { action: 'DELETE', tableName: 'PersonMailAlias', affectedEntityId: alias.id, secondaryAffectedEntity: plainId });
        expect(log).toMatchObject({ actorId: opsId, actorSystem: null });
        expect(auditJson(log.newData)).toMatchObject({ cause: 'contact_add' });
    });

    it('catches a case-variant duplicate with the owner-named 409 (normalizeEmail)', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const variant = ownerEmail.toUpperCase();
        expect(variant).not.toBe(ownerEmail); // sanity: this really is a differently-cased address

        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Someone Else', email: variant }));
        // A dup check on the raw (un-normalized) key would miss here and 500 on the
        // Person.email @unique constraint instead. This must be 409, not 500.
        expect(res.status).toBe(409);
        const data = await res.json();
        expect(data.error).toBe('This email already belongs to Jane Doe');
        expect(data.fields).toEqual(['email']);
    });

    it('catches a whitespace-padded duplicate with the owner-named 409 — normalizeEmail trims, not just lowercases', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const variant = `  ${ownerEmail.toUpperCase()}  `;

        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Someone Else', email: variant }));
        expect(res.status).toBe(409);
        const data = await res.json();
        expect(data.error).toBe('This email already belongs to Jane Doe');
        expect(data.fields).toEqual(['email']);
    });

    it('warns that someone on file has the name, whatever its case and spacing, and adds no one until acknowledged', async () => {
        asSession({ id: opsId, isOperations: true });
        const email = `second-jane-${CREATED_TAG}@example.com`;
        const add = (extra = {}) => POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: ' jane   DOE ', email, ...extra }));

        for (const refused of [await add(), await add({ acknowledgeSameName: 'yes' })]) {
            expect(refused.status).toBe(409);
            const data = await refused.json();
            expect(data.code).toBe(SAME_NAME_CODE);
            expect(data.error).toContain('Jane Doe (#');
            expect(data.error).toContain(`${ownerEmail}, Owner HH ${PERSISTENT_TAG}`);
        }
        expect(await prisma.person.findUnique({ where: { email } })).toBeNull();

        expect((await add({ acknowledgeSameName: true })).status).toBe(200);
        expect(await prisma.person.findUnique({ where: { email } })).not.toBeNull();
    });

    it('still refuses an email on file when the name is acknowledged', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Jane Doe', email: ownerEmail, acknowledgeSameName: true }));
        expect(res.status).toBe(409);
        expect((await res.json()).fields).toEqual(['email']);
    });

    it('sends the new contact no email', async () => {
        asSession({ id: boardId, isBoardMember: true });
        jest.mocked(sendEmail).mockClear();
        const queued = await prisma.emailOutbox.count();
        const email = `quiet-${CREATED_TAG}@example.com`;
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Quiet Contact', email }));
        expect(res.status).toBe(200);
        expect(await prisma.person.findUnique({ where: { email } })).toMatchObject({ name: 'Quiet Contact' });
        expect(sendEmail).not.toHaveBeenCalled();
        expect(await prisma.emailOutbox.count()).toBe(queued);
    });

    it('makes one person of two adds of one address at the same moment, and refuses the other', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const email = `twice-${CREATED_TAG}@example.com`;
        const add = (name: string) => POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name, email }));

        // Both adds are past the duplicate check before either can write.
        const results = await withTwoWritersWaiting(() => Promise.all([add('First'), add('Second')]));

        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        const refused = await results.find((r) => r.status === 409)!.json();
        expect(refused).toEqual({ error: 'This email already belongs to an existing account', fields: ['email'] });
        expect(await prisma.person.count({ where: { email } })).toBe(1);
    });

    it('stores a whitespace-padded email trimmed', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const padded = `  Whitespace-${CREATED_TAG}@Example.com  `;

        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Padded Email', email: padded }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.participant.email).toBe(padded.trim().toLowerCase());

        const created = await prisma.person.findUnique({ where: { id: data.participant.id } });
        expect(created?.email).toBe(padded.trim().toLowerCase());
    });

    it('400s a blank name', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: '   ', email: `blank-name-${CREATED_TAG}@example.com` }));
        expect(res.status).toBe(400);
        const data = await res.json();
        expect(data.error).toBe('Name is required');
    });

    it('400s a malformed email', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Bad Email', email: 'not-an-email' }));
        expect(res.status).toBe(400);
        const data = await res.json();
        expect(data.error).toBe('A valid email is required');
    });

    it('400s a contact with neither a date of birth nor over 25, creating no one', async () => {
        asSession({ id: boardId, isBoardMember: true });
        const email = `no-age-${CREATED_TAG}@example.com`;
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { name: 'No Age', email }));
        expect(res.status).toBe(400);
        expect((await res.json()).fields).toEqual(['dob']);
        expect(await prisma.person.findUnique({ where: { email } })).toBeNull();
    });

    it('stores a given date of birth and leaves it out of the response', async () => {
        asSession({ id: opsId, isOperations: true });
        const dob = `${new Date().getUTCFullYear() - 21}-03-04`;
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { name: 'Adult Contact', email: `adult-${CREATED_TAG}@example.com`, dob }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.participant).not.toHaveProperty('dateOfBirth');
        const created = await prisma.person.findUnique({ where: { id: data.participant.id } });
        expect(created?.dateOfBirth?.toISOString().slice(0, 10)).toBe(dob);
    });

    it.each([
        ['under 18, since a contact leads their own household', `${new Date().getUTCFullYear() - 12}-03-04`, /must be 18 or over/],
        ['that is not a date', 'not-a-date', /as a date/],
    ])('400s a date of birth %s, creating no one', async (_case, dob, message) => {
        asSession({ id: boardId, isBoardMember: true });
        const email = `bad-dob-${CREATED_TAG}@example.com`;
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { name: 'Bad Dob', email, dob }));
        expect(res.status).toBe(400);
        const data = await res.json();
        expect(data.fields).toEqual(['dob']);
        expect(data.error).toMatch(message);
        expect(await prisma.person.findUnique({ where: { email } })).toBeNull();
    });

    it('creates a household + lead for an operations-only actor (the RBAC rework follow-on)', async () => {
        asSession({ id: opsId, isOperations: true });
        const email = `Grace-${CREATED_TAG}@Example.com`;

        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Grace Hopper', email }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.success).toBe(true);

        const created = await prisma.person.findUnique({ where: { id: data.participant.id } });
        expect(created?.email).toBe(email.toLowerCase());

        const log = await expectAuditRow(prisma, {
            action: 'CREATE',
            tableName: 'Person',
            affectedEntityId: created!.id,
            secondaryAffectedEntity: created!.householdId!,
        });
        expect(log.actorId).toBe(opsId);
    });

    it('403s a sysadmin-only actor — intentional, sysadmin is excluded from board-create (a board-only carve-out), not a bug', async () => {
        asSession({ id: sysadminId, isSysadmin: true });
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'Should Not Create', email: `blocked-${CREATED_TAG}@example.com` }));
        expect(res.status).toBe(403);
        expect(await prisma.person.findUnique({ where: { email: `blocked-${CREATED_TAG}@example.com` } })).toBeNull();
    });

    it('401s an anonymous caller', async () => {
        asSession(null);
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'X', email: `anon-${CREATED_TAG}@example.com` }));
        expect(res.status).toBe(401);
    });

    it('403s a plain authenticated user holding no role', async () => {
        asSession({ id: plainId, householdId: plainHh });
        const res = await POST(nreq('http://localhost/api/membership-ops/contacts', 'POST', { over25: true, name: 'X', email: `plainx-${CREATED_TAG}@example.com` }));
        expect(res.status).toBe(403);
    });
});
