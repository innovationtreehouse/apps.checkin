/**
 * @jest-environment node
 *
 * Admission-gate (authorize) boundary tests for EVERY registry route.
 *
 * The generic policy.contract test only checks field-stripping for ALLOWED
 * personas — it early-returns on any status >= 400, so nothing there asserts
 * that an anonymous or under-privileged caller is actually REJECTED by the
 * registry-gated routes. This file closes that hole: for each route it drives
 * the REAL handler and asserts the admission gate.
 *
 *   - unauthenticated caller                       -> 401 (gated routes)
 *   - authenticated caller with NONE of the roles  -> 403 (role-gated routes)
 *   - an allowed caller                            -> 2xx (sanity)
 *
 * Table-driven off the live registry: adding a route to registry.ts adds a row
 * here automatically, and the required roles are pulled from the route's
 * `authorize` spec rather than hardcoded. If a route fails to reject an
 * under-privileged caller, the 403 assertion below fails loudly — that is a
 * live authz hole, not a test bug.
 */
// jest.setup.js installs a global @/lib/prisma mock that rejects all calls;
// this is an integration test that needs the real client to seed personas.
jest.unmock('@/lib/prisma');

import * as fs from 'fs';
import * as path from 'path';
import { allRoutes, authorizeBodyField, CRON_SECRET_ENV, getRoute, type Authorize, type SessionFlagRole } from '@/security/core';
import type { AuthenticatedUser } from '@/types/auth';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { REGISTERED_BEFORE_HANDLER } from './registeredBeforeHandler';
import { configureRuntime as configureBulkDonationRuntime } from '@/lib/bulkDonation/configure';
import { configureRuntime as configureExpenseRuntime } from '@/lib/expense/configure';
import { configureRuntime as configureIncomeRuntime } from '@/lib/income/configure';
import '@/security/registry';
import libraries from '../../libraries.json';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { fixtureProgramName } from '@/test-helpers/programName';
import { householdWithLead } from '@/test-helpers/householdLead';
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
// This tier has no library databases; the qbo-posting and bucket-archive admission cases assert only the gate.
jest.mock('@checkin/expense', () => ({
    ...jest.requireActual('@checkin/expense'),
    runExpenseQbPosting: jest.fn().mockResolvedValue({ failedParts: [] }),
    unfinishedBucketUses: jest.fn().mockResolvedValue([]),
}));
jest.mock('@checkin/bulk-donation', () => ({
    ...jest.requireActual('@checkin/bulk-donation'),
    unfinishedBucketUses: jest.fn().mockResolvedValue([]),
}));
jest.mock('@checkin/income', () => ({
    ...jest.requireActual('@checkin/income'),
    unfinishedBucketUses: jest.fn().mockResolvedValue([]),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;

const TAG = 'registry-authz-test';
const CRON_SHARED = 'registry-authz-shared-cron-secret';

/** Sets the env var behind a cronSecret route's named secret and returns its value. */
function cronSecretFor(endpoint: string): string {
    const authorize = getRoute(endpoint)?.authorize;
    if (typeof authorize !== 'object' || authorize === null || !('cronSecret' in authorize)) {
        throw new Error(`${endpoint} is not a cronSecret route`);
    }
    const value = `registry-authz-${authorize.cronSecret}`;
    process.env[CRON_SECRET_ENV[authorize.cronSecret]] = value;
    return value;
}

type Gate = 'public' | 'session' | 'household-member' | 'anyRole' | 'certifier' | 'program-scoped' | 'catalog-viewer' | 'receipt-submitter' | 'inventory-manager' | 'finance' | 'finance-or-board' | 'expense-approver' | 'expense-signer' | 'cron-secret' | 'household-lead-only' | 'person-or-household-lead' | 'unhandled';

interface RoutePlan {
    endpoint: string;
    method: string;
    routePath: string;
    gate: Gate;
    /** Non-null only for `{ anyRole }` routes — pulled straight from the spec. */
    requiredRoles: SessionFlagRole[] | null;
}

function planAuthorize(authorize: Authorize): { gate: Gate; requiredRoles: SessionFlagRole[] | null } {
    if (authorize === 'public') return { gate: 'public', requiredRoles: null };
    if (authorize === 'authenticated' || authorize === 'self') return { gate: 'session', requiredRoles: null };
    if (authorize === 'household-member') return { gate: 'household-member', requiredRoles: null };
    if (authorize === 'certifier') return { gate: 'certifier', requiredRoles: null };
    if (typeof authorize === 'object' && authorize !== null && 'anyRole' in authorize) {
        return { gate: 'anyRole', requiredRoles: [...authorize.anyRole] };
    }
    // Program-scoped gates: resolveAccess admits a lead/core-vol of THIS program
    // OR a sysadmin/board ('program-roster-staff' also Finance; it and
    // 'program-reservation-staff' also the program's administrators; its
    // { programReservationStaff } form needs that on the body's program too). A
    // plain authenticated user holds none of these → 403.
    if (authorize === 'program-lead-mentor' || authorize === 'program-core-volunteer' || authorize === 'program-roster-staff' || authorize === 'program-reservation-staff'
        || (typeof authorize === 'object' && authorize !== null && 'programReservationStaff' in authorize)) {
        return { gate: 'program-scoped', requiredRoles: null };
    }
    // Catalog: 'catalog-viewer' admits any staff relationship (a plain
    // authenticated user is rejected); 'inventory-manager' admits the role only.
    if (authorize === 'catalog-viewer') return { gate: 'catalog-viewer', requiredRoles: null };
    // Receipt submission: an adult with an ACTIVE membership; a non-member adult, youth or unknown age is rejected.
    if (authorize === 'receipt-submitter') return { gate: 'receipt-submitter', requiredRoles: null };
    if (authorize === 'inventory-manager') return { gate: 'inventory-manager', requiredRoles: null };
    // Finance: neither admits a plain authenticated user or a sysadmin.
    if (authorize === 'finance') return { gate: 'finance', requiredRoles: null };
    if (authorize === 'finance-or-board') return { gate: 'finance-or-board', requiredRoles: null };
    if (authorize === 'expense-approver') return { gate: 'expense-approver', requiredRoles: null };
    // Sign-off: catalog-viewer OR expense-approver; a plain user is neither.
    if (authorize === 'expense-signer') return { gate: 'expense-signer', requiredRoles: null };
    // A scheduled job: only a Bearer of the route's own named secret admits.
    if (typeof authorize === 'object' && authorize !== null && 'cronSecret' in authorize) {
        return { gate: 'cron-secret', requiredRoles: null };
    }
    // Both forms admit a household lead alone, read from the database.
    if (authorize === 'household-lead-only' || (typeof authorize === 'object' && authorize !== null && 'householdLeadOnly' in authorize)) {
        return { gate: 'household-lead-only', requiredRoles: null };
    }
    // The person in the path, if an adult, or a lead of their household; no admin admit.
    if (authorize === 'person-or-household-lead') return { gate: 'person-or-household-lead', requiredRoles: null };
    // household-lead / kiosk: not in the current registry. Surfaced as
    // 'unhandled' so a future route can't be silently skipped — it'll fail the
    // explicit guard test below.
    return { gate: 'unhandled', requiredRoles: null };
}

const PLANS: RoutePlan[] = Array.from(allRoutes()).map(([endpoint, spec]) => {
    const [method, routePath] = endpoint.split(' ');
    return { endpoint, method, routePath, ...planAuthorize(spec.authorize) };
});

// GETs whose admitted answer depends on an outside service this in-process test
// has none of — the Shopify mirror, or QuickBooks: they answer 503 after admission.
const EXTERNAL_GATED_GETS = new Set([
    'GET /api/finance-ops/s-read/sync',
    'GET /api/finance-ops/s-read/sync/status',
    'GET /api/finance-ops/s-read/match-audit',
    'GET /api/budget-owners/quickbooks-classes',
    'GET /api/books-map/quickbooks-accounts',
]);

function importPathFor(routePath: string): string {
    return `@/app${routePath}/route`;
}

/** A registry entry may legally precede its route file (register-first: an
 *  unused defineRoute is inert). Cases that drive the handler are skipped until
 *  the file lands; a file that exists and then fails to import still throws. */
function routeFileExists(routePath: string): boolean {
    const base = path.resolve(__dirname, `../../src/app${routePath}/route`);
    return ['.ts', '.tsx'].some(ext => fs.existsSync(base + ext));
}

describe('Registry route admission gates', () => {
    let plainUser: AuthenticatedUser;
    let leadUser: AuthenticatedUser;
    let payingLeadUser: AuthenticatedUser;
    let payingMembershipId: number;
    let programId: number;
    let eventId: number;
    let bucketId: number;
    let otherPersonId: number;
    let programLeaderId: number;
    let programLeaderHouseholdId: number;
    const householdIds: number[] = [];
    const participantIds: number[] = [];
    const ENV_BEFORE = process.env.CHECKIN_ENV;
    const CRON_ENV_BEFORE = { CRON_SECRET: process.env.CRON_SECRET, ...Object.fromEntries(Object.values(CRON_SECRET_ENV).map(k => [k, process.env[k]])) };

    beforeAll(async () => {
        // Never let the local-kiosk fallback (auth.ts) treat a cookieless,
        // unsigned request as kiosk — that would turn our 401 cases into kiosk.
        process.env.CHECKIN_ENV = 'dev';
        // Bind the library runtimes the routes call into, as server boot (instrumentation.ts) does.
        configureBulkDonationRuntime();
        configureExpenseRuntime();
        configureIncomeRuntime();

        const plain = await fixtureClient.person.create({
            data: {
                name: 'Authz Plain',
                email: `plain-${TAG}@example.com`,
                householdId: await householdWithLead(fixtureClient, { name: `Plain ${TAG}` }),
            },
        });
        participantIds.push(plain.id);
        householdIds.push(plain.householdId);
        plainUser = {
            id: plain.id,
            email: plain.email ?? '',
            householdId: plain.householdId,
            isSysadmin: false,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
        };

        // The not-renewing routes, adding a household member and reading the emergency contacts act only for a household lead; any other caller is refused 403.
        const lead = await fixtureClient.person.create({
            data: {
                name: 'Authz Lead',
                email: `lead-${TAG}@example.com`,
                isHouseholdLead: true,
                household: { create: { name: `Lead ${TAG}` } },
            },
        });
        participantIds.push(lead.id);
        householdIds.push(lead.householdId);
        leadUser = { ...plainUser, id: lead.id, email: lead.email ?? '', householdId: lead.householdId };

        // GET /api/membership/payment answers 409 unless the lead's household has an application awaiting payment.
        const payingLead = await fixtureClient.person.create({
            data: {
                name: 'Authz Paying Lead',
                email: `paying-lead-${TAG}@example.com`,
                isHouseholdLead: true,
                household: { create: { name: `Paying Lead ${TAG}` } },
            },
        });
        participantIds.push(payingLead.id);
        householdIds.push(payingLead.householdId);
        payingLeadUser = { ...plainUser, id: payingLead.id, email: payingLead.email ?? '', householdId: payingLead.householdId };
        const payingMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: payingLead.householdId, status: 'NONE' } });
        payingMembershipId = payingMembership.id;
        await prisma.orgMembershipProcess.create({ data: { orgMembershipId: payingMembership.id, kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, status: 'PENDING_PAYMENT' } });

        // [personId] target outside the caller and their household, so
        // self/own-household edit guards never decide the case.
        const other = await fixtureClient.person.create({
            data: {
                name: 'Authz Other',
                email: `other-${TAG}@example.com`,
                // An adult, so person-or-household-lead routes admit them acting for themself.
                isDeclaredAdult: true,
                householdId: await householdWithLead(fixtureClient, { name: `Other ${TAG}` }),
            },
        });
        participantIds.push(other.id);
        householdIds.push(other.householdId);
        otherPersonId = other.id;
        const programLeader = await fixtureClient.person.create({ data: { name: 'Authz Program Leader', email: `program-leader-${TAG}@example.com`, householdId: await householdWithLead(fixtureClient, { name: `Program Leader ${TAG}` }) } });
        participantIds.push(programLeader.id);
        householdIds.push(programLeader.householdId);
        programLeaderId = programLeader.id;
        programLeaderHouseholdId = programLeader.householdId;

        // For the public route's 2xx sanity (programs/[id]). orgMemberOnly defaults
        // false, so an anonymous caller is admitted and sees it.
        const program = await prisma.program.create({ data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`Authz Program ${TAG}`), leadMentorId: programLeaderId } });
        programId = program.id;

        // For event routes ('GET /api/events/[id]' etc.) whose [id] is an EVENT
        // id, not a program id. Plain authenticated caller is admitted (gate
        // 'session') and the existing event yields a 2xx; the roster is stripped
        // to public for them, which is what the policy intends.
        const event = await prisma.event.create({
            data: { programId, name: `Authz Event ${TAG}`, startAt: new Date(), endAt: new Date() },
        });
        eventId = event.id;

        // For bucket routes ('GET /api/budget-owners/[id]/approvers' etc.) whose
        // [id] is a BUCKET id.
        const bucket = await prisma.budgetOwner.create({ data: { name: `Authz Bucket ${TAG}` } });
        bucketId = bucket.id;
    });

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.CHECKIN_ENV = 'dev';
    });

    afterAll(async () => {
        process.env.CHECKIN_ENV = ENV_BEFORE;
        for (const [k, v] of Object.entries(CRON_ENV_BEFORE)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await prisma.event.deleteMany({ where: { id: eventId } });
        // A driven PUT may have named the other person a treasurer or owner; RESTRICT FKs go first.
        await prisma.budgetOwnerTreasurer.deleteMany({ where: { budgetOwnerId: bucketId } });
        await prisma.budgetOwner.deleteMany({ where: { id: bucketId } });
        await prisma.program.deleteMany({ where: { id: programId } });
        await prisma.orgMembershipProcess.deleteMany({ where: { orgMembershipId: payingMembershipId } });
        await prisma.orgMembership.deleteMany({ where: { id: payingMembershipId } });
        await prisma.person.deleteMany({ where: { household: { householdMembers: { some: { id: { in: participantIds } } } } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    });

    async function call(plan: RoutePlan, headers: Record<string, string> = {}): Promise<Response> {
        const mod = (await import(importPathFor(plan.routePath))) as Record<string, unknown>;
        const verb = mod[plan.method] as ((req: Request, ctx?: unknown) => Promise<Response>) | undefined;
        if (typeof verb !== 'function') {
            throw new Error(`${plan.endpoint}: no ${plan.method} export — registry/route out of sync`);
        }
        // Event routes carry an EVENT id in [id], bucket routes a BUCKET id and
        // household routes the program leader's household, which archive and
        // unarchive refuse with 409 and leave unchanged; [personId] is the other
        // person; everything else uses the program id.
        const idValue = String(
            plan.routePath.startsWith('/api/events/') ? eventId
                : plan.routePath.startsWith('/api/budget-owners/') ? bucketId
                    : plan.routePath.startsWith('/api/membership-ops/households/') ? programLeaderHouseholdId
                        : programId,
        );
        const valueFor = (name: string) => (name === 'personId' ? String(otherPersonId) : idValue);
        // The merge preview answers 400 without the two people it compares.
        const query = plan.endpoint === 'GET /api/membership-ops/people/merge/analyze' ? `?a=${plainUser.id}&b=${otherPersonId}` : '';
        const url = `http://localhost${plan.routePath.replace(/\[(\w+)\]/g, (_, name: string) => valueFor(name))}${query}`;
        const hasParams = /\[(\w+)\]/.test(plan.routePath);
        const ctx = hasParams
            ? { params: Promise.resolve(Object.fromEntries(
                  [...plan.routePath.matchAll(/\[(\w+)\]/g)].map(m => [m[1], valueFor(m[1])]),
              )) }
            : undefined;
        return verb(new Request(url, { method: plan.method, headers }), ctx);
    }

    // Guards the skip below: a wrong path would resolve every route as absent
    // and skip the whole file green.
    it('resolves route files on disk', () => {
        expect(PLANS.filter(p => routeFileExists(p.routePath)).length).toBeGreaterThan(0);
    });

    for (const plan of PLANS) {
        describe(plan.endpoint, () => {
            // Every case using this drives the real handler, so it waits for the
            // route file. The gate check below is static and always runs.
            //
            // Library routes (each libraries.json entry's routePrefixes) are the
            // exception: they are re-export stubs over a checkin-hosted library,
            // which needs its runtime injected at server boot and its own database
            // client — neither exists in this in-process test, and importing the
            // stub pulls the library's workspace deps that the jest env doesn't
            // resolve. So the DRIVING cases skip; the static gate check below
            // still runs (it proves planAuthorize handles catalog-viewer /
            // inventory-manager). Their admission is exercised end-to-end by the
            // library flow tests instead.
            // A prefix also covers its bare root (e.g. GET /api/receipts for /api/receipts/).
            const isLibrary = libraries.flatMap(l => l.routePrefixes).some(p => plan.routePath.startsWith(p) || plan.routePath === p.slice(0, -1));
            const itServed = routeFileExists(plan.routePath) && !isLibrary && !REGISTERED_BEFORE_HANDLER.has(plan.endpoint) ? it : it.skip;

            it('has a handled authorize gate (route not silently skipped)', () => {
                expect(plan.gate).not.toBe('unhandled');
            });

            // ── unauthenticated ───────────────────────────────────────────────
            if (plan.gate === 'public') {
                itServed('admits an unauthenticated caller (public route)', async () => {
                    mockSession.mockResolvedValue(null);
                    const res = await call(plan);
                    expect(res.status).toBeLessThan(400);
                });
            } else {
                itServed('rejects an unauthenticated caller with 401', async () => {
                    mockSession.mockResolvedValue(null);
                    expect((await call(plan)).status).toBe(401);
                });
            }

            // ── authenticated but under-privileged ───────────────────────────
            if (plan.gate === 'anyRole') {
                const roles = (plan.requiredRoles ?? []).join(' | ');
                itServed(`rejects an authenticated caller holding none of [${roles}] with 403`, async () => {
                    // plainUser carries every role flag = false → holds none.
                    mockSession.mockResolvedValue({ user: plainUser });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'certifier') {
                itServed('rejects an authenticated non-certifier (and non-admin) with 403', async () => {
                    // plainUser holds no toolStatuses and no admin flag.
                    mockSession.mockResolvedValue({ user: plainUser });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'program-scoped') {
                itServed('rejects an authenticated caller who is not a lead of this program with 403', async () => {
                    // plainUser leads no program and is not sysadmin/board.
                    mockSession.mockResolvedValue({ user: plainUser });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'finance' || plan.gate === 'finance-or-board' || plan.gate === 'expense-approver') {
                itServed('rejects a sysadmin without FINANCE with 403', async () => {
                    mockSession.mockResolvedValue({ user: { ...plainUser, isSysadmin: true } });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'expense-approver' || plan.gate === 'expense-signer') {
                itServed('rejects an authenticated caller who approves no bucket with 403', async () => {
                    // plainUser holds no flag, leads no program and treasures none.
                    mockSession.mockResolvedValue({ user: plainUser });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'receipt-submitter') {
                itServed('rejects a youth with 403', async () => {
                    mockSession.mockResolvedValue({ user: { ...plainUser, ageBand: 'youth' } });
                    expect((await call(plan)).status).toBe(403);
                });
                itServed('rejects an adult with no ACTIVE membership with 403', async () => {
                    mockSession.mockResolvedValue({ user: { ...plainUser, ageBand: 'adult' } });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'catalog-viewer' || plan.gate === 'inventory-manager') {
                itServed('rejects an authenticated caller with no catalog access with 403', async () => {
                    // plainUser holds no role flag, leads no program, and has no
                    // volunteer claims — denied by both catalog gates.
                    mockSession.mockResolvedValue({ user: plainUser });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'cron-secret') {
                itServed('rejects a sysadmin session holding no secret with 403', async () => {
                    mockSession.mockResolvedValue({ user: { ...plainUser, isSysadmin: true } });
                    expect((await call(plan)).status).toBe(403);
                });
                itServed('rejects a Bearer of the shared CRON_SECRET with 401', async () => {
                    mockSession.mockResolvedValue(null);
                    cronSecretFor(plan.endpoint);
                    process.env.CRON_SECRET = CRON_SHARED;
                    expect((await call(plan, { authorization: `Bearer ${CRON_SHARED}` })).status).toBe(401);
                });
            }
            if (plan.gate === 'household-lead-only') {
                itServed('rejects a sysadmin and board member who leads no household with 403', async () => {
                    mockSession.mockResolvedValue({ user: { ...plainUser, isSysadmin: true, isBoardMember: true } });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            if (plan.gate === 'person-or-household-lead') {
                itServed('rejects a sysadmin and board member acting for someone else with 403', async () => {
                    mockSession.mockResolvedValue({ user: { ...plainUser, isSysadmin: true, isBoardMember: true } });
                    expect((await call(plan)).status).toBe(403);
                });
            }
            // session / household-member / public gates have no role-level
            // under-privileged caller — any authenticated (resp. any) caller is
            // admitted by design, so there is no 403 to assert. Field-level
            // scoping for those is covered by policy.contract + route tests.

            // ── allowed (sanity) ─────────────────────────────────────────────
            const admitted = plan.method === 'GET' ? '2xx' : 'not 401/403';
            // The sweep sends no body, so a gate that reads its target from the body refuses every caller here.
            const readsBody = authorizeBodyField(getRoute(plan.endpoint)?.authorize ?? 'public') !== null;
            (readsBody ? it.skip : itServed)(`admits an allowed caller (${admitted})`, async () => {
                let headers: Record<string, string> = {};
                if (plan.gate === 'public') {
                    mockSession.mockResolvedValue(null);
                } else if (plan.gate === 'cron-secret') {
                    mockSession.mockResolvedValue(null);
                    headers = { authorization: `Bearer ${cronSecretFor(plan.endpoint)}` };
                } else if (plan.gate === 'anyRole') {
                    const role = (plan.requiredRoles ?? [])[0];
                    mockSession.mockResolvedValue({ user: { ...plainUser, [role]: true } });
                } else if (plan.gate === 'certifier' || plan.gate === 'program-scoped') {
                    // Both gates OR-admit isAdmin in resolveAccess, so an admin is the
                    // simplest allowed caller (no tool-status / lead-mentor seeding needed).
                    mockSession.mockResolvedValue({ user: { ...plainUser, isSysadmin: true } });
                } else if (plan.gate === 'catalog-viewer') {
                    // Any role flag admits the viewer gate; isKeyholder is the simplest.
                    mockSession.mockResolvedValue({ user: { ...plainUser, isKeyholder: true } });
                } else if (plan.gate === 'receipt-submitter') {
                    mockSession.mockResolvedValue({ user: { ...plainUser, ageBand: 'adult', isActiveOrgMember: true } });
                } else if (plan.gate === 'inventory-manager') {
                    mockSession.mockResolvedValue({ user: { ...plainUser, isInventoryManager: true } });
                } else if (plan.gate === 'finance' || plan.gate === 'finance-or-board' || plan.gate === 'expense-approver' || plan.gate === 'expense-signer') {
                    mockSession.mockResolvedValue({ user: { ...plainUser, isFinance: true } });
                } else if (plan.routePath.startsWith('/api/events/')) {
                    // events/[id] is authorize:'authenticated' (so gate 'session'), but the
                    // handler fn adds an inline staff-only roster gate the registry grammar
                    // can't express ([id] is an event id). An admin clears that inline gate.
                    mockSession.mockResolvedValue({ user: { ...plainUser, isSysadmin: true } });
                } else if (plan.gate === 'person-or-household-lead') {
                    // The adult named by [personId] acts for themself.
                    mockSession.mockResolvedValue({ user: { ...plainUser, id: otherPersonId, ageBand: 'adult' } });
                } else if (plan.endpoint === 'GET /api/membership/payment') {
                    mockSession.mockResolvedValue({ user: payingLeadUser });
                } else if (plan.gate === 'household-lead-only' || plan.routePath === '/api/membership/not-renewing' || plan.endpoint === 'PATCH /api/household' || plan.endpoint === 'GET /api/household/emergency-contacts') {
                    mockSession.mockResolvedValue({ user: leadUser });
                } else {
                    // session / household-member: any real authenticated user.
                    mockSession.mockResolvedValue({ user: plainUser });
                }
                const res = await call(plan, headers);
                // A write verb can't be driven with an empty body and no owned
                // row, so admission is all that's assertable: a 400 from
                // validation or a 404 from an ownership check both cleared authz.
                if (EXTERNAL_GATED_GETS.has(plan.endpoint)) expect([200, 503]).toContain(res.status);
                else if (plan.method === 'GET') expect(res.status).toBeLessThan(400);
                else expect([401, 403]).not.toContain(res.status);
            });
        });
    }

    // The move gate needs reservation staff on run [id] AND on the body's fromProgramId.
    it('POST /api/programs/[id]/reservations/[personId]/move rejects a leader of run [id] only with 403', async () => {
        const leader = await fixtureClient.person.create({ data: { name: 'Authz Move Leader', email: `move-leader-${TAG}@example.com`, householdId: await householdWithLead(fixtureClient, { name: `Move ${TAG}` }) } });
        participantIds.push(leader.id);
        householdIds.push(leader.householdId);
        const run = { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31') };
        const target = await prisma.program.create({ data: { ...run, ...fixtureProgramName(`Authz Move Target ${TAG}`), leadMentorId: leader.id } });
        const source = await prisma.program.create({ data: { ...run, ...fixtureProgramName(`Authz Move Source ${TAG}`), leadMentorId: programLeaderId } });
        try {
            mockSession.mockResolvedValue({ user: { ...plainUser, id: leader.id, email: leader.email ?? '', householdId: leader.householdId } });
            const mod = (await import('@/app/api/programs/[id]/reservations/[personId]/move/route')) as Record<string, unknown>;
            const POST = mod.POST as (req: Request, ctx?: unknown) => Promise<Response>;
            const req = new Request(`http://localhost/api/programs/${target.id}/reservations/${otherPersonId}/move`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ fromProgramId: source.id }),
            });
            const res = await POST(req, { params: Promise.resolve({ id: String(target.id), personId: String(otherPersonId) }) });
            expect(res.status).toBe(403);
        } finally {
            await prisma.program.deleteMany({ where: { id: { in: [target.id, source.id] } } });
        }
    });
});
