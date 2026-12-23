/**
 * @jest-environment node
 */
/**
 * Integration tests for the payment-plan routes:
 *   GET  /api/finance-ops/payment-plans               (board-only queue)
 *   POST /api/finance-ops/payment-plans               (finance approves → ACTIVE)
 *   POST /api/programs/[id]/request-payment-plan   (request, with IDOR guard)
 *
 * Covers auth rejections (401/403), validation (400/404), the IDOR path
 * (an unrelated authenticated user requesting on someone else's enrollment),
 * and the successful state transitions.
 */
import { sentMail } from '@/test-helpers/sentMail';
import { GET as PlansGet, POST as PlansPost } from '@/app/api/finance-ops/payment-plans/route';
import { POST as RefusePost } from '@/app/api/finance-ops/payment-plans/refuse/route';
import { POST as ManualHoldPost } from '@/app/api/finance-ops/payment-plans/manual-hold/route';
import { POST as RequestPost } from '@/app/api/programs/[id]/request-payment-plan/route';
import { POST as ParticipantsPost, DELETE as ParticipantsDelete } from '@/app/api/programs/[id]/participants/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import * as shopify from '@/lib/shopify/stock';
import { Client } from 'pg';

// Wrap only changeProgramStockWith (call-through) so one test can force a −1 that
// could not be recorded; SWC exports are non-configurable getters, so no spyOn.
jest.mock('@/lib/shopify/stock', () => {
    const actual = jest.requireActual('@/lib/shopify/stock');
    return { ...actual, changeProgramStockWith: jest.fn(actual.changeProgramStockWith) };
});
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { REGISTRY } from '@/lib/email-templates/registry';
import { WITH_EMERGENCY_CONTACT } from '@/test-helpers/emergencyContact';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));
jest.mock('@/lib/notifications', () => ({
    sendNotification: jest.fn(),
}));
jest.mock('@/lib/email');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;
// The manual mock (src/lib/__mocks__/email.ts) records direct sends; the scholarship
// emails go through the email outbox. `mail` reads both. jest.requireMock fetches the
// swapped-in mock so this typechecks against its own shape.
const mail = sentMail(jest.requireMock<typeof import('@/lib/__mocks__/email')>('@/lib/email'));

const TAG = 'payment-plans-test';

// GET is a security handler() and POST a withAuth() wrapper — both take a
// NextRequest. Plain Request carries the fields authenticateRequest reads.
function nextReq(url = 'http://localhost/api/finance-ops/payment-plans', init?: RequestInit) {
    return new Request(url, init) as unknown as import('next/server').NextRequest;
}

describe('Program payment-plan routes', () => {
    let programId: number;
    let mentorId: number;
    let boardId: number;
    let board2Id: number;
    let boardKinId: number;
    let selfId: number;
    let otherId: number;
    let noiseId: number;
    let memberId: number;
    const householdIds: number[] = [];

    beforeAll(async () => {
        const mentor = await fixtureClient.person.create({
            data: { name: 'PP Mentor', email: `mentor-${TAG}@example.com`, householdId: await householdWithLead(fixtureClient, { name: "Test HH", ...WITH_EMERGENCY_CONTACT }) },
        });
        mentorId = mentor.id;
        householdIds.push(mentor.householdId);

        const program = await prisma.program.create({
            data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`PP Program ${TAG}`), leadMentorId: mentorId, enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01') },
        });
        programId = program.id;

        const board = await fixtureClient.person.create({
            data: { name: 'PP Board', email: `board-${TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } } },
        });
        boardId = board.id;
        householdIds.push(board.householdId);

        // A second board member in a DIFFERENT household — the non-conflicted
        // approver, and (since finance-ops excludes sysadmins) the
        // remedy when the first board member has a household conflict.
        const board2 = await fixtureClient.person.create({
            data: { name: 'PP Board Two', email: `board2-${TAG}@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: "Test HH2", ...WITH_EMERGENCY_CONTACT } } },
        });
        board2Id = board2.id;
        householdIds.push(board2.householdId);

        // A household-mate of the board member — the conflict-of-interest target.
        const boardKin = await fixtureClient.person.create({
            data: { name: 'PP Board Kin', email: `boardkin-${TAG}@example.com`, householdId: board.householdId },
        });
        boardKinId = boardKin.id;

        const self = await fixtureClient.person.create({
            // Adult DOB: this persona requests its OWN payment plan, and only a
            // known adult may.
            data: {
                name: 'PP Self',
                email: `self-${TAG}@example.com`,
                dateOfBirth: new Date(Date.now() - (30 * 31556952000)),
                householdId: await householdWithLead(fixtureClient, { name: "Test HH", ...WITH_EMERGENCY_CONTACT }),
            },
        });
        selfId = self.id;
        householdIds.push(self.householdId);

        const other = await fixtureClient.person.create({
            // Adult DOB: this persona self-enrolls and self-requests in tests whose
            // subject is capacity / ACK copy, not the youth gate.
            data: {
                name: 'PP Other',
                email: `other-${TAG}@example.com`,
                dateOfBirth: new Date(Date.now() - (30 * 31556952000)),
                householdId: await householdWithLead(fixtureClient, { name: "Test HH", ...WITH_EMERGENCY_CONTACT }),
            },
        });
        otherId = other.id;
        householdIds.push(other.householdId);

        const noise = await fixtureClient.person.create({
            data: { name: 'PP Noise', email: `noise-${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } } },
        });
        noiseId = noise.id;
        householdIds.push(noise.householdId);

        // Household with an ACTIVE org membership, for the point-in-time snapshot tests.
        const member = await fixtureClient.person.create({
            data: { name: 'PP Member', email: `member-${TAG}@example.com`, isHouseholdLead: true, household: { create: { name: "Member HH", orgMembership: { create: { memberSince: new Date("2026-01-01"), status: 'ACTIVE' } }, ...WITH_EMERGENCY_CONTACT } } },
        });
        memberId = member.id;
        householdIds.push(member.householdId);
    });

    beforeEach(async () => {
        jest.clearAllMocks();
        await mail.clear();
    });

    afterAll(async () => {
        await mail.discard();
        await fixtureClient.programParticipant.deleteMany({ where: { programId } });
        await prisma.program.delete({ where: { id: programId } });
        await prisma.person.deleteMany({
            where: { household: { householdMembers: { some: { id: { in: [mentorId, boardId, board2Id, boardKinId, selfId, otherId, noiseId, memberId] } } } } },
        });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: householdIds } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    });

    // A genuine held request stamps inventoryHeldAt (that's what the apply-time -1
    // does): by default `held` follows `requested`, so enroll({requested:true}) is a
    // real PENDING_HELD row (scholarship queue). Pass held:false explicitly to seed a
    // PENDING_HOLD_FAILED row (the failed-apply state — reconciliation queue).
    async function enroll(participantId: number, opts: { requested: boolean; held?: boolean }) {
        const held = (opts.held ?? opts.requested) ? new Date() : null;
        await fixtureClient.programParticipant.upsert({
            where: { programId_personId: { programId, personId: participantId } },
            // scholarshipRequestKind resets too: the row is reused across cases, and a
            // kind left over from a previous one would read as this request's own.
            update: { status: 'PENDING', isPaymentPlanRequested: opts.requested, pendingSince: new Date(), inventoryHeldAt: held, paymentPlanDeniedAt: null, feeHelpRequest: opts.requested ? 'OPEN' : 'NONE', scholarshipRequestKind: null },
            create: { programId, personId: participantId, status: 'PENDING', isPaymentPlanRequested: opts.requested, feeHelpRequest: opts.requested ? 'OPEN' : 'NONE', pendingSince: new Date(), inventoryHeldAt: held },
        });
    }

    // The cookie is inert except under CHECKIN_ENV=local, where the keyless-kiosk
    // fallback in authenticateRequest hijacks any cookie-less request as `kiosk`.
    function requestReq(body: unknown) {
        return new Request(`http://localhost/api/programs/${programId}/request-payment-plan`, {
            method: 'POST',
            headers: { cookie: 'session=test' },
            body: JSON.stringify(body),
        }) as unknown as import("next/server").NextRequest;
    }

    describe('GET /api/finance-ops/payment-plans', () => {
        it('401 without a session', async () => {
            mockSession.mockResolvedValue(null);
            const res = await PlansGet(nextReq());
            expect(res.status).toBe(401);
        });

        it('403 for a non-board, non-sysadmin user', async () => {
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await PlansGet(nextReq());
            expect(res.status).toBe(403);
        });

        it('returns only PENDING rows with an open request to a board member', async () => {
            await enroll(selfId, { requested: true });   // should appear
            await enroll(noiseId, { requested: false });  // should NOT appear
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            const res = await PlansGet(nextReq());
            expect(res.status).toBe(200);
            const { ProgramParticipant: rows } = await res.json();
            const ids = rows.map((r: { personId: number }) => r.personId);
            expect(ids).toContain(selfId);
            expect(ids).not.toContain(noiseId);
        });

        it('includes each participant\'s CURRENT household org-membership status (live, for the board to decide)', async () => {
            await enroll(memberId, { requested: true });
            await enroll(selfId, { requested: true }); // selfId's household has no OrgMembership row
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            const res = await PlansGet(nextReq());
            expect(res.status).toBe(200);
            const { ProgramParticipant: rows } = await res.json();
            type Row = { personId: number; person: { household?: { orgMembership?: { status: string } | null } | null } };
            const memberRow = (rows as Row[]).find(r => r.personId === memberId);
            const nonMemberRow = (rows as Row[]).find(r => r.personId === selfId);
            expect(memberRow?.person.household?.orgMembership?.status).toBe('ACTIVE');
            expect(nonMemberRow?.person.household?.orgMembership).toBeFalsy();
        });

        it('ships the next-year flag inputs: program.startAt + a BoardSettings key', async () => {
            // The flag itself is derived on the client (the stripper drops ad-hoc
            // booleans); the route's job is only to ship both inputs — the program's
            // start date and the membership-year cutoff singleton. Don't mutate the
            // BoardSettings singleton here (it's global across the integration DB);
            // just assert the key rides along and startAt round-trips.
            const startAt = new Date('2999-10-01T00:00:00Z');
            await prisma.program.update({ where: { id: programId }, data: { startAt } });
            await enroll(selfId, { requested: true });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            const res = await PlansGet(nextReq());
            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body).toHaveProperty('BoardSettings');
            const row = body.ProgramParticipant.find((r: { personId: number }) => r.personId === selfId);
            expect(row.program.startAt).toBe(startAt.toISOString());
        });
    });

    describe('POST /api/finance-ops/payment-plans (approve)', () => {
        it('401 without a session', async () => {
            mockSession.mockResolvedValue(null);
            const res = await PlansPost(nextReq('http://localhost', { method: 'POST', body: '{}' }));
            expect(res.status).toBe(401);
        });

        it('403 for a non-finance user', async () => {
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await PlansPost(nextReq('http://localhost', { method: 'POST', body: JSON.stringify({ programId, personId: selfId }) }));
            expect(res.status).toBe(403);
        });

        it('board approval flips the enrollment to ACTIVE and clears the request flags', async () => {
            await enroll(selfId, { requested: true });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            const res = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId, personId: selfId }),
            }));
            expect(res.status).toBe(200);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.status).toBe('ACTIVE');
            expect(row?.isPaymentPlanRequested).toBe(false);
            expect(row?.pendingSince).toBeNull();

            // No Shopify variant on this program — capacity propagation never engages.
            const data = await res.json();
            expect(data.warning).toBeUndefined();
        });

        // The seat is taken at APPLICATION time, so approval touches no Shopify
        // stock: it consumes the hold and records the seat as taken without a
        // sale. Removing the approved place later returns that seat (+1). A
        // request whose hold failed is approved with no seat taken, records none,
        // and returns none.
        it.each([
            ['held', true],
            ['failed', false],
        ])('approval with a %s hold touches no stock; a later removal returns +1 only when a seat was held', async (_label, held) => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local'; // arms the adjustProgramInventory mock (logs the delta)
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    ...fixtureProgramName(`PP Shopify Program ${TAG}`),
                    leadMentorId: mentorId,
                    enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'),
                    shopifyVariantId: 'dev-mock-variant-pp',
                },
            });
            const inventoryHeldAt = held ? new Date() : null;
            try {
                await fixtureClient.programParticipant.upsert({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: selfId } },
                    update: { status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt },
                    create: { programId: shopifyProgram.id, personId: selfId, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt },
                });
                mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

                const res = await PlansPost(nextReq('http://localhost', {
                    method: 'POST',
                    headers: { cookie: 'session=test' },
                    body: JSON.stringify({ programId: shopifyProgram.id, personId: selfId }),
                }));
                expect(res.status).toBe(200);
                expect((await res.json()).warning).toBeUndefined();

                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: selfId } },
                });
                expect(row?.status).toBe('ACTIVE');
                expect(row?.inventoryHeldAt).toBeNull(); // hold consumed
                expect(row?.seatTakenWithoutSaleAt === null).toBe(!held);
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory'));

                const delRes = await ParticipantsDelete(
                    new Request(`http://localhost/api/programs/${shopifyProgram.id}/participants`, {
                        method: 'DELETE',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: selfId, reason: 'Family moved away' }),
                    }) as unknown as import('next/server').NextRequest,
                    { params: Promise.resolve({ id: String(shopifyProgram.id) }) },
                );
                expect(delRes.status).toBe(200);
                expect((await delRes.json()).warning).toBeUndefined();
                const plusOnes = logSpy.mock.calls.filter(([m]) => String(m).includes('Would adjust inventory by 1 ')).length;
                expect(plusOnes).toBe(held ? 1 : 0);
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        it('stamps wasOrgMemberAtApproval=true approving a participant from an ACTIVE-membership household', async () => {
            await enroll(memberId, { requested: true });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            const res = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId, personId: memberId }),
            }));
            expect(res.status).toBe(200);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: memberId } },
            });
            expect(row?.wasOrgMemberAtApproval).toBe(true);
        });

        it('stamps wasOrgMemberAtApproval=false approving a participant from a non-member household', async () => {
            await enroll(selfId, { requested: true }); // selfId's household has no OrgMembership row
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            const res = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId, personId: selfId }),
            }));
            expect(res.status).toBe(200);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.wasOrgMemberAtApproval).toBe(false);
        });

        it("refuses to approve a plan for the board member's OWN household (conflict of interest); another board member is the remedy", async () => {
            await enroll(boardKinId, { requested: true });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
            const res = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId, personId: boardKinId }),
            }));
            expect(res.status).toBe(403);
            let row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: boardKinId } },
            });
            expect(row?.status).toBe('PENDING'); // unchanged — nothing approved

            // Sysadmins are gated out of finance-ops entirely, so they are
            // not the COI remedy here — a non-conflicted board member is.
            mockSession.mockResolvedValue({ user: { id: boardId, isSysadmin: true } });
            const denied = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId, personId: boardKinId }),
            }));
            expect(denied.status).toBe(403);
            row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: boardKinId } },
            });
            expect(row?.status).toBe('PENDING'); // still unchanged

            // A second board member, from a different household, has no conflict.
            mockSession.mockResolvedValue({ user: { id: board2Id, isBoardMember: true, isFinance: true } });
            const ok = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId, personId: boardKinId }),
            }));
            expect(ok.status).toBe(200);
            row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: boardKinId } },
            });
            expect(row?.status).toBe('ACTIVE');
        });
    });

    describe('POST /api/programs/[id]/request-payment-plan', () => {
        const params = (id: string | number) => ({ params: Promise.resolve({ id: String(id) }) });

        it('401 without a session', async () => {
            mockSession.mockResolvedValue(null);
            const res = await RequestPost(requestReq({ personId: selfId }), params(programId));
            expect(res.status).toBe(401);
        });

        it('400 on a non-numeric program id', async () => {
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(requestReq({ personId: selfId }), params('abc'));
            expect(res.status).toBe(400);
        });

        it('400 when participantId is missing', async () => {
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(requestReq({}), params(programId));
            expect(res.status).toBe(400);
        });

        it('404 when the participant is not enrolled in the program', async () => {
            await fixtureClient.programParticipant.deleteMany({ where: { programId, personId: otherId } });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
            const res = await RequestPost(requestReq({ personId: otherId }), params(programId));
            expect(res.status).toBe(404);
        });

        it('403 (IDOR) when an unrelated user requests on someone else\'s enrollment', async () => {
            await enroll(selfId, { requested: false });
            // `otherId` is just an authenticated user — not self, lead, board, or household lead.
            mockSession.mockResolvedValue({ user: { id: otherId } });
            const res = await RequestPost(requestReq({ personId: selfId }), params(programId));
            expect(res.status).toBe(403);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.isPaymentPlanRequested).toBe(false);
        });

        it('200 when the participant requests their own payment plan', async () => {
            await enroll(selfId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(requestReq({ personId: selfId }), params(programId));
            expect(res.status).toBe(200);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.isPaymentPlanRequested).toBe(true);
        });

        describe('acting for the participant as a household lead', () => {
            const ADULT_DOB = new Date(Date.now() - (40 * 31556952000));
            let selfLeadId: number;
            let selfKinId: number;
            let otherLeadId: number;

            beforeAll(async () => {
                const { householdId } = await prisma.person.findUniqueOrThrow({ where: { id: selfId }, select: { householdId: true } });
                selfLeadId = (await fixtureClient.person.create({
                    data: { name: 'PP Self Lead', email: `selflead-${TAG}@example.com`, dateOfBirth: ADULT_DOB, isHouseholdLead: true, householdId },
                })).id;
                selfKinId = (await fixtureClient.person.create({
                    data: { name: 'PP Self Kin', email: `selfkin-${TAG}@example.com`, dateOfBirth: ADULT_DOB, householdId },
                })).id;
                const otherLead = await fixtureClient.person.create({
                    data: {
                        name: 'PP Other Lead', email: `otherlead-${TAG}@example.com`, dateOfBirth: ADULT_DOB, isHouseholdLead: true,
                        household: { create: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } },
                    },
                });
                otherLeadId = otherLead.id;
                householdIds.push(otherLead.householdId);
            });

            afterAll(async () => {
                await prisma.person.deleteMany({ where: { id: { in: [selfLeadId, selfKinId, otherLeadId] } } });
            });

            const requestAs = async (actorId: number) => {
                await enroll(selfId, { requested: false });
                mockSession.mockResolvedValue({ user: { id: actorId } });
                const res = await RequestPost(requestReq({ personId: selfId }), params(programId));
                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId, personId: selfId } },
                });
                return { status: res.status, requested: row?.isPaymentPlanRequested };
            };

            it("200 when a lead of the participant's household requests", async () => {
                await expect(requestAs(selfLeadId)).resolves.toEqual({ status: 200, requested: true });
            });

            it('403 when a lead of another household requests', async () => {
                await expect(requestAs(otherLeadId)).resolves.toEqual({ status: 403, requested: false });
            });

            it("403 when a non-lead of the participant's household requests", async () => {
                await expect(requestAs(selfKinId)).resolves.toEqual({ status: 403, requested: false });
            });
        });

        it('records the kind the family stated', async () => {
            await enroll(selfId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(requestReq({ personId: selfId, kind: 'SCHOLARSHIP' }), params(programId));
            expect(res.status).toBe(200);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.scholarshipRequestKind).toBe('SCHOLARSHIP');
        });

        it('400 on a kind that is not one of the three', async () => {
            await enroll(selfId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(requestReq({ personId: selfId, kind: 'FREE_MONEY' }), params(programId));
            expect(res.status).toBe(400);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.isPaymentPlanRequested).toBe(false);
        });

        it('a kind-less request still records (drain-window client), leaving the kind null', async () => {
            await enroll(selfId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(requestReq({ personId: selfId }), params(programId));
            expect(res.status).toBe(200);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.isPaymentPlanRequested).toBe(true);
            expect(row?.scholarshipRequestKind).toBeNull();
        });

        it('a kind-less re-POST does NOT erase a kind the family already stated', async () => {
            await enroll(selfId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: selfId } });
            await RequestPost(requestReq({ personId: selfId, kind: 'PAYMENT_PLAN' }), params(programId));
            // Same shape a stale tab mid-deploy sends: no kind at all.
            await RequestPost(requestReq({ personId: selfId }), params(programId));

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.scholarshipRequestKind).toBe('PAYMENT_PLAN');
        });

        it('409 when the enrollment is not awaiting payment (already ACTIVE)', async () => {
            await fixtureClient.programParticipant.upsert({
                where: { programId_personId: { programId, personId: selfId } },
                update: { status: 'ACTIVE', isPaymentPlanRequested: false, feeHelpRequest: 'NONE', inventoryHeldAt: null },
                create: { programId, personId: selfId, status: 'ACTIVE', isPaymentPlanRequested: false, feeHelpRequest: 'NONE' },
            });
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RequestPost(requestReq({ personId: selfId }), params(programId));
            expect(res.status).toBe(409);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row?.isPaymentPlanRequested).toBe(false);
        });

        // Scholarship lifecycle drives inventory (product decision 2026-07-06):
        // APPLICATION decrements Shopify by 1 — only on the false->true transition.
        describe('Shopify inventory (apply time)', () => {
            let shopifyProgramId: number;

            beforeAll(async () => {
                const p = await prisma.program.create({
                    data: { leadMentorId: mentorId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`PP Apply Shopify Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: 'dev-mock-variant-apply-pp' },
                });
                shopifyProgramId = p.id;
            });

            afterAll(async () => {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgramId } });
                await prisma.program.delete({ where: { id: shopifyProgramId } });
            });

            it('decrements the single-pool variant by 1 on the false->true transition', async () => {
                const prevCheckinEnv = process.env.CHECKIN_ENV;
                process.env.CHECKIN_ENV = 'local';
                const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
                try {
                    await fixtureClient.programParticipant.upsert({
                        where: { programId_personId: { programId: shopifyProgramId, personId: selfId } },
                        update: { status: 'PENDING', isPaymentPlanRequested: false, feeHelpRequest: 'NONE', inventoryHeldAt: null, pendingSince: new Date() },
                        create: { programId: shopifyProgramId, personId: selfId, status: 'PENDING', isPaymentPlanRequested: false, feeHelpRequest: 'NONE', pendingSince: new Date() },
                    });
                    mockSession.mockResolvedValue({ user: { id: selfId } });

                    // CHECKIN_ENV=local also arms the keyless-kiosk fallback in
                    // authenticateRequest, which hijacks any cookie-less request as
                    // `kiosk` -> 403 before the session/role gate runs — send a cookie.
                    const req = new Request(`http://localhost/api/programs/${shopifyProgramId}/request-payment-plan`, {
                        method: 'POST',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: selfId }),
                    }) as unknown as import('next/server').NextRequest;
                    const res = await RequestPost(req, params(shopifyProgramId));
                    expect(res.status).toBe(200);
                    const data = await res.json();
                    expect(data.warning).toBeUndefined();

                    expect(logSpy).toHaveBeenCalledWith(
                        expect.stringContaining('Would adjust inventory by -1 for variant: dev-mock-variant-apply-pp'),
                    );
                } finally {
                    logSpy.mockRestore();
                    process.env.CHECKIN_ENV = prevCheckinEnv;
                }
            });

            it('does NOT fire a second -1 on an idempotent re-request (already requested)', async () => {
                const prevCheckinEnv = process.env.CHECKIN_ENV;
                process.env.CHECKIN_ENV = 'local';
                const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
                try {
                    await fixtureClient.programParticipant.update({
                        where: { programId_personId: { programId: shopifyProgramId, personId: selfId } },
                        data: { isPaymentPlanRequested: true, feeHelpRequest: 'OPEN' },
                    });
                    mockSession.mockResolvedValue({ user: { id: selfId } });

                    const req = new Request(`http://localhost/api/programs/${shopifyProgramId}/request-payment-plan`, {
                        method: 'POST',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: selfId }),
                    }) as unknown as import('next/server').NextRequest;
                    const res = await RequestPost(req, params(shopifyProgramId));
                    expect(res.status).toBe(200);
                    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory'));
                } finally {
                    logSpy.mockRestore();
                    process.env.CHECKIN_ENV = prevCheckinEnv;
                }
            });
        });
    });

    describe('POST /api/finance-ops/payment-plans/refuse', () => {
        // Cookie header: harmless when CHECKIN_ENV isn't 'local', and required for
        // the tests below that DO flip it to 'local' — see the comment on the
        // approve-endpoint's Shopify test above for why (keyless-kiosk fallback).
        const refuseReq = (body: unknown) => new Request('http://localhost/api/finance-ops/payment-plans/refuse', {
            method: 'POST',
            headers: { cookie: 'session=test' },
            body: JSON.stringify(body),
        }) as unknown as import('next/server').NextRequest;

        it('401 without a session', async () => {
            mockSession.mockResolvedValue(null);
            const res = await RefusePost(refuseReq({ programId, personId: selfId }));
            expect(res.status).toBe(401);
        });

        it('403 for a non-finance user', async () => {
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await RefusePost(refuseReq({ programId, personId: selfId }));
            expect(res.status).toBe(403);
        });

        it('409 when there is no pending payment-plan request', async () => {
            await enroll(otherId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
            const res = await RefusePost(refuseReq({ programId, personId: otherId }));
            expect(res.status).toBe(409);
        });

        it("refuses to refuse a plan for the board member's OWN household (conflict of interest)", async () => {
            await enroll(boardKinId, { requested: true });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
            const res = await RefusePost(refuseReq({ programId, personId: boardKinId }));
            expect(res.status).toBe(403);

            const row = await prisma.programParticipant.findUnique({
                where: { programId_personId: { programId, personId: boardKinId } },
            });
            expect(row?.isPaymentPlanRequested).toBe(true); // unchanged
        });

        it('denies a pending request: no Shopify op, hold persists, denial stamped', async () => {
            const fetchSpy = jest.spyOn(global, 'fetch');
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: mentorId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`PP Refuse Shopify Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: 'dev-mock-variant-refuse-pp' },
            });
            try {
                // inventoryHeldAt set, as APPLICATION would have stamped it.
                await fixtureClient.programParticipant.upsert({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: selfId } },
                    update: { status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt: new Date() },
                    create: { programId: shopifyProgram.id, personId: selfId, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt: new Date() },
                });
                mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

                const res = await RefusePost(refuseReq({ programId: shopifyProgram.id, personId: selfId }));
                expect(res.status).toBe(200);
                expect((await res.json()).warning).toBeUndefined();

                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: selfId } },
                });
                expect(row?.isPaymentPlanRequested).toBe(false);
                expect(row?.status).toBe('PENDING'); // still holds the enrollment
                expect(row?.inventoryHeldAt).not.toBeNull(); // hold persists — no +1
                expect(row?.paymentPlanDeniedAt).not.toBeNull(); // denial stamped

                const audit = await prisma.auditLog.findFirst({
                    where: { actorId: boardId, tableName: 'ProgramParticipant', affectedEntityId: selfId, secondaryAffectedEntity: shopifyProgram.id, action: 'EDIT' },
                });
                expect(audit).not.toBeNull();

                expect(fetchSpy).not.toHaveBeenCalled(); // no Shopify op at all

                // Double-refuse: the second call finds no open
                // request -> 409, no-op.
                const second = await RefusePost(refuseReq({ programId: shopifyProgram.id, personId: selfId }));
                expect(second.status).toBe(409);
                expect(fetchSpy).not.toHaveBeenCalled();
            } finally {
                fetchSpy.mockRestore();
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });

        it('refuses a re-request after a denial: no -1, denial and hold kept', async () => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            const shopifyProgram = await prisma.program.create({
                data: { leadMentorId: mentorId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`PP Reapply Shopify Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: 'dev-mock-variant-reapply-pp' },
            });
            const reqParams = (id: string | number) => ({ params: Promise.resolve({ id: String(id) }) });
            try {
                await fixtureClient.programParticipant.upsert({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: selfId } },
                    update: { status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt: new Date() },
                    create: { programId: shopifyProgram.id, personId: selfId, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt: new Date() },
                });

                // Deny -> no Shopify op, hold persists, deniedAt stamped.
                mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
                const refuseRes = await RefusePost(refuseReq({ programId: shopifyProgram.id, personId: selfId }));
                expect(refuseRes.status).toBe(200);
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory'));

                let row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: selfId } },
                });
                expect(row?.inventoryHeldAt).not.toBeNull();
                expect(row?.paymentPlanDeniedAt).not.toBeNull();

                // A re-request after the denial is refused; the family follows up with finance.
                logSpy.mockClear();
                mockSession.mockResolvedValue({ user: { id: selfId } });
                const reapplyRes = await RequestPost(
                    new Request(`http://localhost/api/programs/${shopifyProgram.id}/request-payment-plan`, {
                        method: 'POST',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: selfId }),
                    }) as unknown as import('next/server').NextRequest,
                    reqParams(shopifyProgram.id),
                );
                expect(reapplyRes.status).toBe(409);
                expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Would adjust inventory'));

                row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: shopifyProgram.id, personId: selfId } },
                });
                expect(row?.isPaymentPlanRequested).toBe(false);
                expect(row?.paymentPlanDeniedAt).not.toBeNull(); // denial kept
                expect(row?.inventoryHeldAt).not.toBeNull(); // still held throughout
            } finally {
                logSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: shopifyProgram.id } });
                await prisma.program.delete({ where: { id: shopifyProgram.id } });
            }
        });
    });

    describe('Composed: scholarship holds a capacity seat with no Shopify involvement', () => {
        it('enroll (PENDING) -> request plan -> board approves -> ACTIVE, seat held, no fetch fires', async () => {
            // A priced program needs a variant (an unsellable one is refused at
            // enrollment), and the hold's -1 goes through the local mock — so the
            // whole journey still fires no Shopify HTTP call.
            const scholarshipProgram = await prisma.program.create({
                data: {
                    appliesToYear: 2026,
                    startAt: new Date('2026-01-01'),
                    endAt: new Date('2026-12-31'),
                    ...fixtureProgramName(`PP Scholarship Program ${TAG}`),
                    leadMentorId: mentorId,
                    enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'),
                    maxParticipants: 1,
                    orgMemberPriceCents: 1000,
                    nonOrgMemberPriceCents: 1500,
                    shopifyVariantId: `dev-mock-variant-scholarship-${TAG}`,
                },
            });

            const fetchSpy = jest.spyOn(global, 'fetch');
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local';

            try {
                // 1. Participant enrolls — paid program, so lands PENDING and
                // occupies the single capacity slot (capacity counts ALL statuses).
                mockSession.mockResolvedValue({ user: { id: selfId } });
                const enrollRes = await ParticipantsPost(
                    new Request(`http://localhost/api/programs/${scholarshipProgram.id}/participants`, {
                        method: 'POST',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: selfId }),
                    }) as unknown as import('next/server').NextRequest,
                    { params: Promise.resolve({ id: String(scholarshipProgram.id) }) },
                );
                expect(enrollRes.status).toBe(200);
                expect((await enrollRes.json()).enrollment.status).toBe('PENDING');

                // 2. Participant requests a scholarship / payment plan.
                const requestRes = await RequestPost(
                    requestReq({ personId: selfId }),
                    { params: Promise.resolve({ id: String(scholarshipProgram.id) }) },
                );
                expect(requestRes.status).toBe(200);
                // Asking confirms nothing: the place and its fee wait for finance.
                expect(await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: scholarshipProgram.id, personId: selfId } },
                })).toMatchObject({ status: 'PENDING', feeHelpRequest: 'OPEN', enrollmentBasis: null, shopifyOrderId: null });

                // 3. Board approves via finance-ops — no Shopify checkout involved.
                mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
                const approveRes = await PlansPost(
                    new Request('http://localhost', {
                        method: 'POST',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ programId: scholarshipProgram.id, personId: selfId }),
                    }) as unknown as import('next/server').NextRequest,
                );
                expect(approveRes.status).toBe(200);

                const row = await prisma.programParticipant.findUnique({
                    where: { programId_personId: { programId: scholarshipProgram.id, personId: selfId } },
                });
                expect(row?.status).toBe('ACTIVE');
                expect(fetchSpy).not.toHaveBeenCalled();

                // 4. Capacity still holds: a second enrollee is rejected while the
                // scholarship seat counts against maxParticipants.
                mockSession.mockResolvedValue({ user: { id: otherId } });
                const secondRes = await ParticipantsPost(
                    new Request(`http://localhost/api/programs/${scholarshipProgram.id}/participants`, {
                        method: 'POST',
                        headers: { cookie: 'session=test' },
                        body: JSON.stringify({ personId: otherId }),
                    }) as unknown as import('next/server').NextRequest,
                    { params: Promise.resolve({ id: String(scholarshipProgram.id) }) },
                );
                expect(secondRes.status).toBe(400);
                expect((await secondRes.json()).error).toMatch(/maximum capacity/);
            } finally {
                fetchSpy.mockRestore();
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: scholarshipProgram.id } });
                await prisma.program.delete({ where: { id: scholarshipProgram.id } });
            }
        });
    });

    describe('starting over after a denial', () => {
        it.each<[string, string | undefined]>([
            ['removes the place', undefined],
            ['keeps the place as history', 'withdraw'],
        ])('asking again is refused until they withdraw and enroll again, when the withdrawal %s', async (_label, mode) => {
            const prevCheckinEnv = process.env.CHECKIN_ENV;
            process.env.CHECKIN_ENV = 'local'; // arms the stock mock
            const program = await prisma.program.create({
                data: {
                    leadMentorId: mentorId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'),
                    ...fixtureProgramName(`PP Start Over Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'),
                    orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1500, shopifyVariantId: 'dev-mock-variant-start-over-pp',
                },
            });
            const key = { programId_personId: { programId: program.id, personId: selfId } };
            const params = { params: Promise.resolve({ id: String(program.id) }) };
            const send = (method: string, body: object) => new Request('http://localhost/api/programs/x', {
                method,
                headers: { cookie: 'session=test' },
                body: JSON.stringify({ personId: selfId, ...body }),
            }) as unknown as import('next/server').NextRequest;
            const asFamily = () => mockSession.mockResolvedValue({ user: { id: selfId } });
            const enrollSelf = () => ParticipantsPost(send('POST', {}), params);
            const ask = () => RequestPost(send('POST', { kind: 'PAYMENT_PLAN' }), params);
            try {
                asFamily();
                expect((await enrollSelf()).status).toBe(200);
                expect((await ask()).status).toBe(200);
                mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
                expect((await RefusePost(send('POST', { programId: program.id }))).status).toBe(200);

                asFamily();
                expect((await ask()).status).toBe(409);
                expect(await prisma.programParticipant.findUniqueOrThrow({ where: key })).toMatchObject({ status: 'PENDING', feeHelpRequest: 'DENIED' });

                expect((await ParticipantsDelete(send('DELETE', { mode }), params)).status).toBe(200);
                expect((await prisma.programParticipant.findUnique({ where: key }))?.status).toBe(mode && 'WITHDRAWN');
                expect((await enrollSelf()).status).toBe(200);
                expect(await prisma.programParticipant.findUniqueOrThrow({ where: key })).toMatchObject({
                    status: 'PENDING', feeHelpRequest: 'NONE', isPaymentPlanRequested: false, paymentPlanDeniedAt: null, inventoryHeldAt: null,
                });

                expect((await ask()).status).toBe(200);
                expect(await prisma.programParticipant.findUniqueOrThrow({ where: key })).toMatchObject({
                    status: 'PENDING', feeHelpRequest: 'OPEN', paymentPlanDeniedAt: null, inventoryHeldAt: expect.any(Date),
                });
            } finally {
                process.env.CHECKIN_ENV = prevCheckinEnv;
                await fixtureClient.programParticipant.deleteMany({ where: { programId: program.id } });
                await prisma.program.delete({ where: { id: program.id } });
            }
        });
    });

    // Scholarship state is board/finance-confidential: a program's volunteer lead
    // mentor must neither initiate a request nor read the hardship fields
    // (paymentPlanDeniedAt / inventoryHeldAt) off any response; and a failed
    // Shopify -1 must not leave a phantom hold behind.
    describe('confidentiality + failed-hold rollback', () => {
        const params = (id: string | number) => ({ params: Promise.resolve({ id: String(id) }) });

        it('403 when the program lead mentor requests a payment plan for a participant', async () => {
            await enroll(otherId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: mentorId } });
            const res = await RequestPost(requestReq({ personId: otherId }), params(programId));
            expect(res.status).toBe(403);
        });

        it('request and DELETE responses carry no raw participant row (no hardship fields)', async () => {
            await enroll(selfId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: selfId } });

            const reqRes = await RequestPost(requestReq({ personId: selfId }), params(programId));
            expect(reqRes.status).toBe(200);
            const reqBody = await reqRes.json();
            expect(reqBody.success).toBe(true);
            expect(reqBody.participant).toBeUndefined();

            const delRes = await ParticipantsDelete(
                new Request(`http://localhost/api/programs/${programId}/participants`, {
                    method: 'DELETE',
                    body: JSON.stringify({ personId: selfId }),
                }) as unknown as import('next/server').NextRequest,
                params(programId),
            );
            expect(delRes.status).toBe(200);
            const delBody = await delRes.json();
            expect(delBody.success).toBe(true);
            expect(delBody.enrollment).toBeUndefined();
        });

        it('a Shopify -1 that fails to push still holds the seat: the -1 stays owed in the stock carry', async () => {
            // Default env: shopifyMockActive() is false and no credentials are
            // configured, so the push fails after the -1 is recorded.
            const p = await prisma.program.create({
                data: { leadMentorId: mentorId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`PP Rollback Shopify Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: 'dev-mock-variant-rollback-pp' },
            });
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: p.id, personId: selfId, status: 'PENDING', isPaymentPlanRequested: false, feeHelpRequest: 'NONE', pendingSince: new Date() },
                });
                mockSession.mockResolvedValue({ user: { id: selfId } });

                const res = await RequestPost(
                    new Request(`http://localhost/api/programs/${p.id}/request-payment-plan`, {
                        method: 'POST',
                        body: JSON.stringify({ personId: selfId }),
                    }) as unknown as import('next/server').NextRequest,
                    params(p.id),
                );
                expect(res.status).toBe(200);
                expect((await res.json()).warning).toBeUndefined(); // nothing for the applicant to do

                // The hold stands (PENDING_HELD), and the program owes Shopify the -1.
                const row = await prisma.programParticipant.findUniqueOrThrow({
                    where: { programId_personId: { programId: p.id, personId: selfId } },
                });
                expect(row.status).toBe('PENDING');
                expect(row.inventoryHeldAt).not.toBeNull();
                expect(row.isPaymentPlanRequested).toBe(true);
                const program = await prisma.program.findUniqueOrThrow({ where: { id: p.id } });
                expect(program.shopifyStockCarry).toBe(-1);
                expect(program.shopifyStockPushNeededAt).not.toBeNull();
            } finally {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: p.id } });
                await prisma.program.delete({ where: { id: p.id } });
            }
        });
    });

    // The PENDING_HOLD_FAILED model: hold-failed rows (req=true, held=null) are a
    // distinct state served by a SEPARATE board queue, resolved by manual-hold, and
    // approvable/deniable only as a deliberate override.
    describe('PENDING_HOLD_FAILED — two queues, manual-hold, override', () => {
        const holdReq = (body: unknown) => new Request('http://localhost/api/finance-ops/payment-plans/manual-hold', {
            method: 'POST',
            headers: { cookie: 'session=test' },
            body: JSON.stringify(body),
        }) as unknown as import('next/server').NextRequest;

        it('the two queues return DISJOINT sets: scholarship = held, reconciliation = hold-failed', async () => {
            await enroll(selfId, { requested: true, held: true });    // PENDING_HELD → scholarship queue
            await enroll(otherId, { requested: true, held: false });  // PENDING_HOLD_FAILED → reconciliation queue
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            const scholarship = await (await PlansGet(nextReq())).json();
            const holds = await (await PlansGet(nextReq('http://localhost/api/finance-ops/payment-plans?queue=holds'))).json();
            const sIds = scholarship.ProgramParticipant.map((r: { personId: number }) => r.personId);
            const hIds = holds.ProgramParticipant.map((r: { personId: number }) => r.personId);

            expect(sIds).toContain(selfId);
            expect(sIds).not.toContain(otherId);
            expect(hIds).toContain(otherId);
            expect(hIds).not.toContain(selfId);
        });

        it('manual-hold stamps inventoryHeldAt, moving PENDING_HOLD_FAILED → PENDING_HELD (no Shopify call)', async () => {
            const fetchSpy = jest.spyOn(global, 'fetch');
            try {
                await enroll(selfId, { requested: true, held: false }); // PENDING_HOLD_FAILED
                mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

                const res = await ManualHoldPost(holdReq({ programId, personId: selfId }));
                expect(res.status).toBe(200);
                expect(fetchSpy).not.toHaveBeenCalled(); // human removed the seat by hand; route touches no Shopify

                const row = await prisma.programParticipant.findUniqueOrThrow({
                    where: { programId_personId: { programId, personId: selfId } },
                });
                expect(row.inventoryHeldAt).not.toBeNull(); // now PENDING_HELD
                expect(row.isPaymentPlanRequested).toBe(true);
                expect(row.status).toBe('PENDING');

                // The row now appears in the scholarship queue and no longer in the reconciliation queue.
                const scholarship = await (await PlansGet(nextReq())).json();
                expect(scholarship.ProgramParticipant.map((r: { personId: number }) => r.personId)).toContain(selfId);

                // Second manual-hold is a no-op 409 (already held).
                const second = await ManualHoldPost(holdReq({ programId, personId: selfId }));
                expect(second.status).toBe(409);
            } finally {
                fetchSpy.mockRestore();
            }
        });

        it('manual-hold 409s on a genuine held request (nothing to reconcile)', async () => {
            await enroll(selfId, { requested: true, held: true }); // already PENDING_HELD
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
            const res = await ManualHoldPost(holdReq({ programId, personId: selfId }));
            expect(res.status).toBe(409);
        });

        it('401 without a session calling manual-hold', async () => {
            mockSession.mockResolvedValue(null);
            const res = await ManualHoldPost(holdReq({ programId, personId: selfId }));
            expect(res.status).toBe(401);
        });

        it('403 for a non-board user calling manual-hold', async () => {
            mockSession.mockResolvedValue({ user: { id: selfId } });
            const res = await ManualHoldPost(holdReq({ programId, personId: selfId }));
            expect(res.status).toBe(403);
        });

        it('approve override works on a hold-failed row (phantom comp — the gated path)', async () => {
            await enroll(selfId, { requested: true, held: false }); // PENDING_HOLD_FAILED
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
            const res = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId, personId: selfId }),
            }));
            expect(res.status).toBe(200);
            const row = await prisma.programParticipant.findUniqueOrThrow({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row.status).toBe('ACTIVE');
            expect(row.isPaymentPlanRequested).toBe(false);
        });

        it('denying a hold-failed row records the denial on the place and in the audit log', async () => {
            await enroll(selfId, { requested: true, held: false }); // PENDING_HOLD_FAILED
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
            const res = await RefusePost(new Request('http://localhost/api/finance-ops/payment-plans/refuse', {
                method: 'POST',
                headers: { cookie: 'session=test' },
                body: JSON.stringify({ programId, personId: selfId }),
            }) as unknown as import('next/server').NextRequest);
            expect(res.status).toBe(200);
            const row = await prisma.programParticipant.findUniqueOrThrow({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row.status).toBe('PENDING');
            expect(row.isPaymentPlanRequested).toBe(false);
            expect(row.inventoryHeldAt).toBeNull();
            expect(row.feeHelpRequest).toBe('DENIED');

            const audit = await prisma.auditLog.findFirstOrThrow({
                where: { tableName: 'ProgramParticipant', affectedEntityId: selfId, secondaryAffectedEntity: programId, actorId: boardId },
                orderBy: { id: 'desc' },
            });
            expect(audit.newData).toMatchObject({ reason: 'payment_plan_denied_no_hold' });
        });

        it('a manual hold landing between the held and unheld deny steps wins: the deny 409s and the hold stays', async () => {
            await enroll(selfId, { requested: true, held: false }); // PENDING_HOLD_FAILED
            const auditsBefore = await prisma.auditLog.count({ where: { tableName: 'ProgramParticipant', affectedEntityId: selfId, secondaryAffectedEntity: programId } });
            // The hold is written, uncommitted, on a connection outside the app's pool: the
            // deny sees no committed hold, so it tries only its unheld step, which waits on the row lock.
            const holder = new Client({ connectionString: process.env.DATABASE_URL });
            await holder.connect();
            let deny!: Promise<Response>;
            try {
                await holder.query('BEGIN');
                await holder.query(
                    `UPDATE "ProgramParticipant" SET "inventoryHeldAt" = now()
                     WHERE "programId" = $1 AND "personId" = $2 AND status = 'PENDING' AND "inventoryHeldAt" IS NULL AND "isPaymentPlanRequested"`,
                    [programId, selfId],
                );
                mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });
                deny = RefusePost(new Request('http://localhost/api/finance-ops/payment-plans/refuse', {
                    method: 'POST',
                    headers: { cookie: 'session=test' },
                    body: JSON.stringify({ programId, personId: selfId }),
                }) as unknown as import('next/server').NextRequest);
                let waiting = 0;
                for (let i = 0; i < 100 && waiting === 0; i++) {
                    await holder.query('SELECT pg_stat_clear_snapshot()');
                    const { rows } = await holder.query<{ n: number }>(
                        `SELECT count(*)::int AS n FROM pg_stat_activity
                         WHERE datname = current_database() AND pid <> pg_backend_pid()
                           AND wait_event_type = 'Lock' AND query LIKE '%"ProgramParticipant"%'`,
                    );
                    waiting = rows[0].n;
                    if (waiting === 0) await new Promise((r) => setTimeout(r, 50));
                }
                expect(waiting).toBe(1);
                await holder.query('COMMIT');
            } finally {
                await holder.end();
            }

            expect((await deny).status).toBe(409);
            const row = await prisma.programParticipant.findUniqueOrThrow({
                where: { programId_personId: { programId, personId: selfId } },
            });
            expect(row.status).toBe('PENDING');
            expect(row.isPaymentPlanRequested).toBe(true);
            expect(row.inventoryHeldAt).not.toBeNull();
            expect(row.paymentPlanDeniedAt).toBeNull();
            expect(await prisma.auditLog.count({ where: { tableName: 'ProgramParticipant', affectedEntityId: selfId, secondaryAffectedEntity: programId } })).toBe(auditsBefore);
        });
    });

    describe('email behavior', () => {
        const REVIEW_TEAM_EMAILS = [`finance-${TAG}@example.com`];
        let emailProgramId: number;
        const createdPersonIds: number[] = [];
        const createdHouseholdIds: number[] = [];

        const params = (id: string | number) => ({ params: Promise.resolve({ id: String(id) }) });
        const refuseReq = (body: unknown) => new Request('http://localhost/api/finance-ops/payment-plans/refuse', {
            method: 'POST',
            body: JSON.stringify(body),
        }) as unknown as import('next/server').NextRequest;

        async function makeHousehold(label: string): Promise<number> {
            const id = await householdWithLead(fixtureClient, { name: `Email ${label} ${TAG}`, ...WITH_EMERGENCY_CONTACT });
            createdHouseholdIds.push(id);
            return id;
        }
        async function makePerson(
            label: string,
            householdId: number,
            opts: { isHouseholdLead?: boolean } = {},
        ): Promise<{ id: number; email: string }> {
            const email = `email-${label}-${TAG}@example.com`;
            const p = await fixtureClient.person.create({
                data: {
                    name: `Email ${label}`,
                    email,
                    householdId,
                    // Adult DOB: these personas request their own payment plans.
                    dateOfBirth: new Date(Date.now() - (30 * 31556952000)),
                    isHouseholdLead: opts.isHouseholdLead ?? false,
                },
            });
            createdPersonIds.push(p.id);
            return { id: p.id, email };
        }

        let restoreBoardSettings: () => Promise<void> = async () => {};
        beforeAll(async () => {
            const p = await prisma.program.create({
                data: { leadMentorId: mentorId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`PP Email Behavior Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01') },
            });
            emailProgramId = p.id;
            // The review team is the finance list.
            restoreBoardSettings = await snapshotBoardSettings();
            await prisma.boardSettings.upsert({ where: { id: 1 }, update: { financeAlertEmailAddress: REVIEW_TEAM_EMAILS[0] }, create: { id: 1, financeAlertEmailAddress: REVIEW_TEAM_EMAILS[0] } });
        });

        afterAll(async () => {
            await restoreBoardSettings();
            await fixtureClient.programParticipant.deleteMany({ where: { programId: emailProgramId } });
            await prisma.person.deleteMany({ where: { householdId: { in: createdHouseholdIds } } });
            await prisma.household.deleteMany({ where: { id: { in: createdHouseholdIds } } });
            await prisma.program.delete({ where: { id: emailProgramId } });
        });

        it('a fresh request (PENDING_UNPAID → HELD) sends the review-team notify and the household ack, each once', async () => {
            const householdId = await makeHousehold('fresh');
            const participant = await makePerson('fresh-participant', householdId);
            await fixtureClient.programParticipant.create({
                data: { programId: emailProgramId, personId: participant.id, status: 'PENDING', isPaymentPlanRequested: false, feeHelpRequest: 'NONE', pendingSince: new Date() },
            });
            mockSession.mockResolvedValue({ user: { id: participant.id } });

            const res = await RequestPost(requestReq({ personId: participant.id }), params(emailProgramId));
            expect(res.status).toBe(200);

            const sent = (await mail.sent());
            const review = sent.filter((e) => e.subject.startsWith('New scholarship / payment-plan request'));
            expect(review.map((e) => e.to).sort()).toEqual(REVIEW_TEAM_EMAILS);
            const ack = sent.filter((e) => e.subject === 'We received your scholarship / payment-plan request');
            expect(ack).toEqual([expect.objectContaining({ to: participant.email })]);
        });

        it('a double-submitted request sends the review-team notify and the ack once', async () => {
            const householdId = await makeHousehold('double');
            const participant = await makePerson('double-participant', householdId);
            await fixtureClient.programParticipant.create({
                data: { programId: emailProgramId, personId: participant.id, status: 'PENDING', isPaymentPlanRequested: false, feeHelpRequest: 'NONE', pendingSince: new Date() },
            });
            mockSession.mockResolvedValue({ user: { id: participant.id } });

            const [a, b] = await Promise.all([
                RequestPost(requestReq({ personId: participant.id }), params(emailProgramId)),
                RequestPost(requestReq({ personId: participant.id }), params(emailProgramId)),
            ]);
            expect([a.status, b.status]).toEqual([200, 200]);

            const sent = (await mail.sent());
            const review = sent.filter((e) => e.subject.startsWith('New scholarship / payment-plan request'));
            expect(review.map((e) => e.to).sort()).toEqual(REVIEW_TEAM_EMAILS);
            const ack = sent.filter((e) => e.subject === 'We received your scholarship / payment-plan request');
            expect(ack).toHaveLength(1);
        });

        it('a no-op re-POST (already PENDING_HELD) sends zero emails', async () => {
            const householdId = await makeHousehold('noop');
            const participant = await makePerson('noop-participant', householdId);
            await fixtureClient.programParticipant.create({
                data: { programId: emailProgramId, personId: participant.id, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt: new Date() },
            });
            mockSession.mockResolvedValue({ user: { id: participant.id } });

            const res = await RequestPost(requestReq({ personId: participant.id }), params(emailProgramId));
            expect(res.status).toBe(200);
            expect((await mail.sent())).toHaveLength(0);
        });

        it('a refused re-request after denial sends zero emails', async () => {
            const householdId = await makeHousehold('redeny');
            const participant = await makePerson('redeny-participant', householdId);
            await fixtureClient.programParticipant.create({
                data: {
                    programId: emailProgramId, personId: participant.id, status: 'PENDING',
                    isPaymentPlanRequested: false, feeHelpRequest: 'DENIED', pendingSince: new Date(),
                    inventoryHeldAt: new Date(), paymentPlanDeniedAt: new Date(),
                },
            });
            mockSession.mockResolvedValue({ user: { id: participant.id } });

            const res = await RequestPost(requestReq({ personId: participant.id }), params(emailProgramId));
            expect(res.status).toBe(409);
            expect((await mail.sent())).toHaveLength(0);
        });

        // User decision: an applicant receives EXACTLY ONE automatic email (the
        // request ack, covered above). Approve and deny send NO automatic email —
        // the board communicates decisions manually — even though a household lead
        // (a plausible recipient) exists on the household.
        it('approve sends no automatic email', async () => {
            const householdId = await makeHousehold('approve');
            await makePerson('approve-lead', householdId, { isHouseholdLead: true });
            const participant = await makePerson('approve-participant', householdId);
            await fixtureClient.programParticipant.create({
                data: { programId: emailProgramId, personId: participant.id, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt: new Date() },
            });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            await mail.clear();
            const res = await PlansPost(nextReq('http://localhost', {
                method: 'POST',
                body: JSON.stringify({ programId: emailProgramId, personId: participant.id }),
            }));
            expect(res.status).toBe(200);

            expect((await mail.sent())).toHaveLength(0);
        });

        it('deny sends no automatic email', async () => {
            const householdId = await makeHousehold('deny');
            await makePerson('deny-lead', householdId, { isHouseholdLead: true });
            const participant = await makePerson('deny-participant', householdId);
            await fixtureClient.programParticipant.create({
                data: { programId: emailProgramId, personId: participant.id, status: 'PENDING', isPaymentPlanRequested: true, feeHelpRequest: 'OPEN', pendingSince: new Date(), inventoryHeldAt: new Date() },
            });
            mockSession.mockResolvedValue({ user: { id: boardId, isBoardMember: true, isFinance: true } });

            await mail.clear();
            const res = await RefusePost(refuseReq({ programId: emailProgramId, personId: participant.id }));
            expect(res.status).toBe(200);

            expect((await mail.sent())).toHaveLength(0);
        });
    });

    describe('scholarship ACK templates (scholarship.ackProgram, scholarship.ackProgramHoldFailed)', () => {
        const params = (id: string | number) => ({ params: Promise.resolve({ id: String(id) }) });
        const PROGRAM_NAME = `PP Program ${TAG}`; // == the name programId was created with, in beforeAll
        const KEYS = ['scholarship.ackProgram', 'scholarship.ackProgramHoldFailed'];

        afterEach(async () => {
            await prisma.emailTemplate.deleteMany({ where: { key: { in: KEYS } } });
        });

        it("the Board's saved subject + body (with {{programName}}) are used for the program ACK", async () => {
            await prisma.emailTemplate.create({
                data: { key: 'scholarship.ackProgram', subject: 'Custom Program ACK Subject', body: 'Thanks for applying to {{programName}}!' },
            });
            await enroll(selfId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: selfId } });

            const res = await RequestPost(requestReq({ personId: selfId }), params(programId));
            expect(res.status).toBe(200);

            const ack = (await mail.sent()).find((e) => e.subject === 'Custom Program ACK Subject');
            expect(ack).toBeTruthy();
            expect(ack!.html).toContain(`<p>Thanks for applying to ${PROGRAM_NAME}!</p>`);
        });

        it('with no saved row the program ACK sends the default subject + body', async () => {
            await enroll(otherId, { requested: false });
            mockSession.mockResolvedValue({ user: { id: otherId } });

            const res = await RequestPost(requestReq({ personId: otherId }), params(programId));
            expect(res.status).toBe(200);

            const ack = (await mail.sent()).find((e) => e.subject === REGISTRY['scholarship.ackProgram'].defaultSubject);
            expect(ack).toBeTruthy();
            expect(ack!.html).toContain(`request for ${PROGRAM_NAME}. The Scholarship Review Team`);
        });

        it('Shopify-failure branch: sends the hold-failed template, not the program ACK', async () => {
            await prisma.emailTemplate.createMany({
                data: [
                    { key: 'scholarship.ackProgram', subject: 'Program ACK Subject', body: 'This program template must NOT appear in the failure-branch email.' },
                    { key: 'scholarship.ackProgramHoldFailed', subject: 'Custom Failure Subject', body: 'Your request is recorded; a board member will finish the seat hold.' },
                ],
            });
            const p = await prisma.program.create({
                data: { leadMentorId: mentorId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName(`PP Ack Rollback Shopify Program ${TAG}`), enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), shopifyVariantId: 'dev-mock-variant-ack-rollback-pp' },
            });
            // Only a −1 the stock writer could not even record takes the failure branch.
            jest.mocked(shopify.changeProgramStockWith).mockRejectedValueOnce(new shopify.StockNotRecordedError('stock carry could not be written'));
            try {
                await fixtureClient.programParticipant.create({
                    data: { programId: p.id, personId: selfId, status: 'PENDING', isPaymentPlanRequested: false, feeHelpRequest: 'NONE', pendingSince: new Date() },
                });
                mockSession.mockResolvedValue({ user: { id: selfId } });

                const res = await RequestPost(
                    new Request(`http://localhost/api/programs/${p.id}/request-payment-plan`, {
                        method: 'POST',
                        body: JSON.stringify({ personId: selfId }),
                    }) as unknown as import('next/server').NextRequest,
                    params(p.id),
                );
                expect(res.status).toBe(200);
                const body = await res.json();
                expect(body.warning).toMatch(/board/i); // the hard-coded operational-incident copy

                const ack = (await mail.sent()).find((e) => e.subject === 'Custom Failure Subject');
                expect(ack).toBeTruthy();
                expect(ack!.html).toContain('<p>Your request is recorded; a board member will finish the seat hold.</p>');
                expect((await mail.sent()).some((e) => e.html.includes('must NOT appear'))).toBe(false);
            } finally {
                await fixtureClient.programParticipant.deleteMany({ where: { programId: p.id } });
                await prisma.program.delete({ where: { id: p.id } });
            }
        });
    });
});
