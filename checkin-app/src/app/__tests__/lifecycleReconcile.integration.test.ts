/**
 * @jest-environment node
 */
/**
 * Integration tests for the invariant-driven lifecycle reconciler
 * against a real DB.
 *
 *  - I1 heal: an ACTIVE enrollment with a stranded `inventoryHeldAt` (the two-step
 *    crash window) is cleared, the missed `+1` is fired via
 *    adjustProgramInventory, an AuditLog row records the heal, and the row then
 *    validates clean.
 *  - report-only: a non-I1 violation (membership `paidAt` on an INTAKE process)
 *    is recorded for the Problems list but NEVER mutated. Its stored step also
 *    disagrees with its derived one, a second finding on the same row.
 *  - record: each off-diagram row keeps its first-reported time while it stays,
 *    and gets a new one when it leaves and returns; nothing goes through the
 *    Shopify failure channel.
 *  - acknowledge: a Problems Dismiss, with its note, hides the row from Problems
 *    and shows on the Lifecycle tab's row.
 *  - job history: a thrown heal records a failed item on the cron run.
 *  - clean: a row that validates clean produces no violation.
 *  - authz: the System Status GET rejects anon (401) and a plain user (403) —
 *    the negative-authz coverage authzRegistry.test.ts requires.
 *
 * Shopify is mocked (no network). The Shopify client mock exists to prove
 * the reconciler never reports through it (SWC's non-configurable exports block jest.spyOn).
 */
import { reportShopifyFailure } from '@/lib/shopify/client';
import { adjustProgramInventory, changeProgramStockWith } from '@/lib/shopify/stock';
import { GET as CRON_GET } from '@/app/api/cron/lifecycle-reconcile/route';
import { DRIFT_LIBRARY, driftProblemItems, runLifecycleReconcile, scanLifecycleViolations, withAcknowledgements } from '@/lib/lifecycleDrift';
import { dismissProblem, withoutDismissed } from '@/lib/problems';
import { GET as LIFECYCLE_GET } from '@/app/api/system-status/lifecycle/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { toRow, validate } from '@/lib/programs/enrollmentState';
import { getServerSession } from 'next-auth/next';

import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { applicationTracks } from '@/test-helpers/applicationTracks';
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/shopify/stock', () => ({
    __esModule: true,
    adjustProgramInventory: jest.fn(),
    changeProgramStockWith: jest.fn((...a: unknown[]) => jest.requireActual('@/test-helpers/stockWith').forwardStockWith(...a)),
}));
jest.mock('@/lib/shopify/client', () => ({
    __esModule: true,
    reportShopifyFailure: jest.fn(),
}));

const adjustSpy = adjustProgramInventory as jest.Mock;
const reportSpy = reportShopifyFailure as jest.Mock;

const TAG = 'lifecycle-reconcile-test';
const VARIANT = `dev-mock-variant-${TAG}`;
const ADMIN_EMAIL = `self-${TAG}@example.com`;

/** The recorded off-diagram rows, as `key: invariant`. */
const recorded = async () => (await prisma.lifecycleDriftReport.findMany()).map((r) => `${r.key}: ${r.invariant}`);

describe('lifecycle reconciler — invariant-driven sweep over a real DB', () => {
    let programId: number;
    let selfId: number;
    const processIds: number[] = [];
    const requestIds: number[] = [];
    let restoreBoardSettings: () => Promise<void> = async () => {};

    beforeAll(async () => {
        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({ where: { id: 1 }, update: { sysadminEmailAddress: ADMIN_EMAIL }, create: { id: 1, sysadminEmailAddress: ADMIN_EMAIL } });
        const self = await fixtureClient.person.create({
            data: { name: 'LCR Self', email: ADMIN_EMAIL, isSysadmin: true, isHouseholdLead: true, household: { create: { name: 'HH' } } },
        });
        selfId = self.id;
        const program = await prisma.program.create({
            data: { leadMentorId: selfId, appliesToYear: 2026, startAt: new Date("2026-01-01"), endAt: new Date("2026-12-31"), ...fixtureProgramName(`LCR Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: VARIANT },
        });
        programId = program.id;
    });

    afterAll(async () => {
        await restoreBoardSettings();
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
        await prisma.auditLog.deleteMany({ where: { tableName: 'ProgramParticipant', secondaryAffectedEntity: programId } });
        await prisma.cronRunLog.deleteMany({ where: { job: 'lifecycle-reconcile' } });
        await prisma.auditLog.deleteMany({ where: { tableName: 'PROBLEM_DISMISS', actorId: selfId } });
        await prisma.program.delete({ where: { id: programId } });
        const person = await prisma.person.findUnique({ where: { id: selfId }, select: { householdId: true } });
        await prisma.person.delete({ where: { id: selfId } });
        if (person) await prisma.household.deleteMany({ where: { id: person.householdId } });
    });

    beforeEach(() => {
        jest.clearAllMocks();
        // Default: no network, calls succeed. Individual specs assert against these.
        adjustSpy.mockResolvedValue(true);
        reportSpy.mockResolvedValue(undefined);
    });

    afterEach(async () => {
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        if (processIds.length) await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
        processIds.length = 0;
        if (requestIds.length) await fixtureClient.signingRequest.deleteMany({ where: { id: { in: requestIds } } });
        requestIds.length = 0;
        await prisma.lifecycleDriftReport.deleteMany({});
        await prisma.problemDismissal.deleteMany({ where: { library: DRIFT_LIBRARY } });
    });

    it('I1: heals ACTIVE + stranded hold — clears held, fires +1, audit-logs, validates clean', async () => {
        await fixtureClient.programParticipant.create({
            data: { programId, personId: selfId, status: 'ACTIVE', inventoryHeldAt: new Date() },
        });

        const summary = await runLifecycleReconcile();

        // Row healed: hold cleared, now on-diagram.
        const row = await prisma.programParticipant.findUniqueOrThrow({
            where: { programId_personId: { programId, personId: selfId } },
        });
        expect(row.inventoryHeldAt).toBeNull();
        expect(row.status).toBe('ACTIVE');
        expect(validate(toRow(row))).toBeNull();

        // The missed release fired: adjustProgramInventory(program, +1).
        expect(adjustSpy).toHaveBeenCalledWith(
            expect.objectContaining({ id: programId, shopifyVariantId: VARIANT }),
            1,
            'reconcile-heal',
        );

        // Audit trail for the heal.
        const audit = await prisma.auditLog.findFirst({
            where: { tableName: 'ProgramParticipant', affectedEntityId: selfId, secondaryAffectedEntity: programId, action: 'EDIT' },
        });
        expect(audit).not.toBeNull();

        // A healed row is NOT also reported to the board.
        expect(summary.healed).toBeGreaterThanOrEqual(1);
        expect((await recorded()).some((r) => r.includes(`person ${selfId}`))).toBe(false);
    });

    it('I1: once the sale has ended, clears the stranded hold without a +1', async () => {
        await prisma.program.update({ where: { id: programId }, data: { saleEndedAt: new Date() } });
        try {
            await fixtureClient.programParticipant.create({
                data: { programId, personId: selfId, status: 'ACTIVE', inventoryHeldAt: new Date() },
            });

            await runLifecycleReconcile();

            const row = await prisma.programParticipant.findUniqueOrThrow({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row.inventoryHeldAt).toBeNull();
            expect(adjustSpy).not.toHaveBeenCalledWith(expect.objectContaining({ shopifyVariantId: VARIANT }), expect.anything());
        } finally {
            await prisma.program.update({ where: { id: programId }, data: { saleEndedAt: null } });
        }
    });

    it('non-I1: reports a membership INTAKE-with-payment violation but does NOT mutate it', async () => {
        const proc = await prisma.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', status: 'INTAKE', subjectPersonId: selfId, paidAt: new Date() },
        });
        processIds.push(proc.id);

        await runLifecycleReconcile();

        expect(await recorded()).toContain(`process ${proc.id}: intake-is-unpaid`);

        // NOT mutated — a human resolves ambiguous violations.
        const after = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: proc.id } });
        expect(after.status).toBe('INTAKE');
        expect(after.paidAt).not.toBeNull();
    });

    const offDiagramProcess = async () => {
        const proc = await prisma.orgMembershipProcess.create({
            data: { kind: 'PERSON_BG', status: 'INTAKE', subjectPersonId: selfId, paidAt: new Date() },
        });
        processIds.push(proc.id);
        return proc.id;
    };

    it('records many rows as Problems alerts, and nothing through the Shopify channel', async () => {
        const first = await offDiagramProcess();
        const second = await offDiagramProcess();

        await runLifecycleReconcile();

        const items = await driftProblemItems();
        expect(items.map((i) => i.id)).toEqual(expect.arrayContaining([`process ${first}`, `process ${second}`]));
        expect(items.every((i) => i.alert && i.href === '/system-status/lifecycle')).toBe(true);
        expect(reportSpy).not.toHaveBeenCalled();
        const logged = await prisma.integrationErrorLog.findMany({ where: { source: 'shopify', message: { contains: `process ${first}` } } });
        expect(logged).toEqual([]);
    });

    it('a second run keeps an unchanged row as first reported and adds a later one as new', async () => {
        const first = await offDiagramProcess();
        await runLifecycleReconcile();
        const [before] = await prisma.lifecycleDriftReport.findMany({ where: { key: `process ${first}`, invariant: 'intake-is-unpaid' } });
        const second = await offDiagramProcess();

        const summary = await runLifecycleReconcile();

        // The new row breaks its invariant and its stored step disagrees with its derived one.
        expect(summary.newViolations).toBe(2);
        const [after] = await prisma.lifecycleDriftReport.findMany({ where: { key: `process ${first}`, invariant: 'intake-is-unpaid' } });
        expect(after.firstReportedAt).toEqual(before.firstReportedAt);
        expect(await recorded()).toContain(`process ${second}: intake-is-unpaid`);
    });

    it('a row that leaves and returns is new again', async () => {
        const id = await offDiagramProcess();
        await runLifecycleReconcile();

        await prisma.orgMembershipProcess.update({ where: { id }, data: { paidAt: null } });
        await runLifecycleReconcile();
        expect(await prisma.lifecycleDriftReport.count({ where: { key: `process ${id}`, invariant: 'intake-is-unpaid' } })).toBe(0);

        await prisma.orgMembershipProcess.update({ where: { id }, data: { paidAt: new Date() } });
        const summary = await runLifecycleReconcile();

        expect(summary.newViolations).toBe(1);
        expect(await recorded()).toContain(`process ${id}: intake-is-unpaid`);
    });

    it('a Problems Dismiss with a note hides the row from Problems and shows on the Lifecycle tab', async () => {
        const id = await offDiagramProcess();
        await runLifecycleReconcile();

        await dismissProblem({ library: DRIFT_LIBRARY, step: 'intake-is-unpaid', id: `process ${id}` }, { userId: selfId }, 'Known legacy row');

        const listed = await withoutDismissed((await driftProblemItems()).map((i) => ({ ...i, library: DRIFT_LIBRARY })));
        expect(listed.filter((i) => i.step === 'intake-is-unpaid').map((i) => i.id)).not.toContain(`process ${id}`);
        const { violations } = await scanLifecycleViolations();
        const [mine] = (await withAcknowledgements(violations)).filter((v) => v.key === `process ${id}` && v.invariant === 'intake-is-unpaid');
        expect(mine.acknowledgement).toMatchObject({ by: 'LCR Self', note: 'Known legacy row' });
    });

    it('a thrown heal is a failed item on the job history, and the row stays recorded', async () => {
        process.env.CRON_SECRET = 'test-secret';
        await fixtureClient.programParticipant.create({
            data: { programId, personId: selfId, status: 'ACTIVE', inventoryHeldAt: new Date() },
        });
        (changeProgramStockWith as jest.Mock).mockRejectedValueOnce(new Error('heal failed'));
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        const res = await CRON_GET(new Request('http://localhost/api/cron/lifecycle-reconcile', {
            headers: { authorization: 'Bearer test-secret' },
        }));

        expect(errorSpy).toHaveBeenCalled();
        errorSpy.mockRestore();
        expect((await res.json()).failed).toBe(1);
        const run = await prisma.cronRunLog.findFirstOrThrow({ where: { job: 'lifecycle-reconcile' }, orderBy: { id: 'desc' } });
        expect(run.success).toBe(true);
        expect(run.error).toBe('1 item(s) failed');
        expect(await recorded()).toContain(`program ${programId} / person ${selfId}: I1`);
    });

    it('a settled PERSON_AGREEMENT is not a violation — the signature alone completes it', async () => {
        // markContractSigned flips an individual agreement straight to ACTIVE with no
        // bgClearedAt: it has no membership, no payment and no background-check gate.
        // Judging it by the membership convergence reports every adult child who signs.
        const proc = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_AGREEMENT', membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('PERSON_AGREEMENT', 'ACTIVE'), subjectPersonId: selfId, contractSignedAt: new Date() },
        });
        processIds.push(proc.id);
        await fixtureClient.signingRequest.create({ data: { id: proc.id, document: 'MEMBERSHIP', subjectPersonId: selfId, contractSignedAt: proc.contractSignedAt } });
        requestIds.push(proc.id);

        const { violations } = await scanLifecycleViolations();

        expect(violations.filter((v) => v.key === `process ${proc.id}`)).toEqual([]);
    });

    it('clean: a row that validates clean produces no violation', async () => {
        await fixtureClient.programParticipant.create({
            data: { programId, personId: selfId, status: 'ACTIVE', inventoryHeldAt: null },
        });

        const { violations } = await scanLifecycleViolations();

        const mine = violations.find((v) => v.key === `program ${programId} / person ${selfId}`);
        expect(mine).toBeUndefined();
    });

    it('authz: System Status GET rejects anon (401) and a plain user (403)', async () => {
        const req = () => new Request('http://localhost/api/system-status/lifecycle') as never;

        (getServerSession as jest.Mock).mockResolvedValue(null);
        expect((await LIFECYCLE_GET(req())).status).toBe(401);

        (getServerSession as jest.Mock).mockResolvedValue({
            user: { id: selfId, isSysadmin: false, isBoardMember: false },
        });
        expect((await LIFECYCLE_GET(req())).status).toBe(403);
    });
});
