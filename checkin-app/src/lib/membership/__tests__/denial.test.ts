/**
 * @jest-environment node
 */
import type { TxClient } from '@/lib/db-client';
import { personActor } from '@/lib/auditActor';
import type { DbClient } from '@/lib/db-client';
import { applyHouseholdDenial, DENIAL_REVIEW_CLOSE_REASON, DENIAL_REVOKE_REASON, notifyBoardOfDenial } from '@/lib/membership/denial';
import { enqueueBoardPaymentException } from '@/lib/membership/boardAlerts';
import { recordPaymentException } from '@/lib/finance/reconcile/exceptions';

jest.mock('@/lib/finance/reconcile/exceptions', () => ({
    recordPaymentException: jest.fn(),
}));
jest.mock('@/lib/membership/boardAlerts', () => ({ enqueueBoardPaymentException: jest.fn() }));

const recordException = recordPaymentException as jest.MockedFunction<typeof recordPaymentException>;
const notifyBoard = enqueueBoardPaymentException as jest.MockedFunction<typeof enqueueBoardPaymentException>;

const DENIED_HH = 10;
const LEAD = 101;
const CHILD = 102;

type Review = { id: number; trustedAdultId: number; status: string };

function fakeTx(opts: {
    adults: { id: number }[];
    reviews: Review[];
    enrollments?: { personId: number; programId: number }[];
    volunteers?: { personId: number; programId: number }[];
    programsLed?: { id: number; leadMentorId: number }[];
    instancesLed?: { programId: number; leadMentorId: number }[];
    checkReviews?: { id: number }[];
    /** Audit rows per check review, read for a rejection it still carries. */
    reviewAudits?: Record<number, { oldData: unknown; newData: unknown }[]>;
}) {
    const tx = {
        person: {
            findMany: jest.fn().mockResolvedValue([{ id: LEAD }, { id: CHILD }]),
        },
        trustedAdult: { findMany: jest.fn().mockResolvedValue(opts.adults) },
        trustedAdultReview: {
            findMany: jest.fn(({ where }: { where: { trustedAdultId: number; status: { notIn: string[] } } }) =>
                Promise.resolve(opts.reviews.filter((r) => r.trustedAdultId === where.trustedAdultId && !where.status.notIn.includes(r.status)))),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        auditLog: {
            create: jest.fn().mockResolvedValue({}),
            findMany: jest.fn(({ where }: { where: { affectedEntityId: number } }) => Promise.resolve(opts.reviewAudits?.[where.affectedEntityId] ?? [])),
        },
        orgMembershipProcess: {
            findMany: jest.fn().mockResolvedValue(opts.checkReviews ?? []),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        programParticipant: { findMany: jest.fn().mockResolvedValue(opts.enrollments ?? []), update: jest.fn(), updateMany: jest.fn(), delete: jest.fn(), deleteMany: jest.fn() },
        programVolunteer: { findMany: jest.fn().mockResolvedValue(opts.volunteers ?? []), delete: jest.fn(), deleteMany: jest.fn() },
        program: { findMany: jest.fn().mockResolvedValue(opts.programsLed ?? []), update: jest.fn(), updateMany: jest.fn() },
        programInstance: { findMany: jest.fn().mockResolvedValue(opts.instancesLed ?? []), update: jest.fn(), updateMany: jest.fn() },
        $queryRaw: jest.fn().mockResolvedValue([]),
    };
    return { tx, client: tx as unknown as TxClient };
}

const actor = personActor(99);

beforeEach(() => {
    recordException.mockReset();
    let id = 500;
    recordException.mockImplementation(async (_db, kind) => ({ kind, severity: 'CRITICAL', exceptionId: ++id }));
});

describe('applyHouseholdDenial — trusted adults', () => {
    it('looks up both directions: the household\'s own records and its members trusted elsewhere', async () => {
        const { tx, client } = fakeTx({ adults: [], reviews: [] });
        await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(tx.trustedAdult.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { OR: [{ householdId: DENIED_HH }, { trustedAdultPersonId: { in: [LEAD, CHILD] } }] },
        }));
    });

    it('revokes every live review on both sides and audits each with the actor and reason', async () => {
        const { tx, client } = fakeTx({
            adults: [{ id: 1 }, { id: 2 }],
            reviews: [
                { id: 11, trustedAdultId: 1, status: 'APPROVED' },
                { id: 12, trustedAdultId: 1, status: 'PENDING_BOARD_REVIEW' },
                { id: 21, trustedAdultId: 2, status: 'APPROVED' },
                { id: 22, trustedAdultId: 2, status: 'EXPIRED' },
            ],
        });

        const outcome = await applyHouseholdDenial(client, DENIED_HH, actor);

        expect(outcome.revokedReviewIds).toEqual([11, 12, 21, 22]);
        expect(tx.trustedAdultReview.updateMany).toHaveBeenCalledWith({ where: { id: { in: [11, 12] } }, data: { status: 'REVOKED' } });
        expect(tx.trustedAdultReview.updateMany).toHaveBeenCalledWith({ where: { id: { in: [21, 22] } }, data: { status: 'REVOKED' } });
        expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(4);
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                actorId: 99,
                tableName: 'TrustedAdult',
                affectedEntityId: 2,
                oldData: { status: 'APPROVED', reviewId: 21 },
                newData: { status: 'REVOKED', reviewId: 21, reason: DENIAL_REVOKE_REASON, deniedHouseholdId: DENIED_HH },
            }),
        });
    });

    it('leaves already-revoked reviews and the board\'s own denials as they are', async () => {
        const { tx, client } = fakeTx({
            adults: [{ id: 1 }],
            reviews: [
                { id: 11, trustedAdultId: 1, status: 'REVOKED' },
                { id: 12, trustedAdultId: 1, status: 'DENIED' },
            ],
        });
        const outcome = await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(outcome.revokedReviewIds).toEqual([]);
        expect(tx.trustedAdultReview.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('applyHouseholdDenial — check reviews', () => {
    it('asks for waiting, unrejected reviews of its members, or requested for the household and naming nobody', async () => {
        const { tx, client } = fakeTx({ adults: [], reviews: [] });
        await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(tx.orgMembershipProcess.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: {
                kind: 'PERSON_BG',
                status: 'PENDING_BG_REVIEW',
                attestations: { none: { result: 'REJECT' } },
                OR: [{ requestedForHouseholdId: DENIED_HH, subjectPersonId: null }, { subjectPersonId: { in: [LEAD, CHILD] } }],
            },
        }));
    });

    it('closes an unjudged review as unjudged, from the step it waited at', async () => {
        const { tx, client } = fakeTx({ adults: [], reviews: [], checkReviews: [{ id: 31 }] });
        const outcome = await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(outcome.closedCheckReviewIds).toEqual([31]);
        expect(tx.orgMembershipProcess.updateMany).toHaveBeenCalledWith({
            where: { id: 31, status: 'PENDING_BG_REVIEW', attestations: { none: { result: 'REJECT' } } },
            data: { status: 'ARCHIVED', archivedFromStatus: 'PENDING_BG_REVIEW', stageEnteredAt: expect.any(Date), archivedAt: expect.any(Date), archivedReason: 'DENIAL' },
        });
        expect(tx.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                actorId: 99,
                tableName: 'OrgMembershipProcess',
                affectedEntityId: 31,
                oldData: { status: 'PENDING_BG_REVIEW' },
                newData: { status: 'ARCHIVED', reason: DENIAL_REVIEW_CLOSE_REASON, deniedHouseholdId: DENIED_HH },
            }),
        });
    });

    it('keeps a review sent back after a rejection open', async () => {
        const { tx, client } = fakeTx({
            adults: [],
            reviews: [],
            checkReviews: [{ id: 32 }],
            reviewAudits: { 32: [{ oldData: { status: 'BLOCKED' }, newData: { status: 'PENDING_BG_REVIEW', action: 'board reset' } }] },
        });
        const outcome = await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(outcome.closedCheckReviewIds).toEqual([]);
        expect(tx.orgMembershipProcess.updateMany).not.toHaveBeenCalled();
    });

    it('skips a review that moved on before its lock', async () => {
        const { tx, client } = fakeTx({ adults: [], reviews: [], checkReviews: [{ id: 33 }] });
        tx.orgMembershipProcess.updateMany.mockResolvedValue({ count: 0 });
        const outcome = await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(outcome.closedCheckReviewIds).toEqual([]);
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
});

describe('applyHouseholdDenial — board items', () => {
    it('raises each member\'s tie to each program once, and removes none of them', async () => {
        const { tx, client } = fakeTx({
            adults: [],
            reviews: [],
            enrollments: [{ personId: CHILD, programId: 7 }],
            volunteers: [{ personId: LEAD, programId: 8 }],
            programsLed: [{ id: 8, leadMentorId: LEAD }],
            instancesLed: [{ programId: 9, leadMentorId: LEAD }],
        });

        const outcome = await applyHouseholdDenial(client, DENIED_HH, actor);

        expect(recordException.mock.calls.map(([db, kind, ref]) => [db, kind, ref])).toEqual([
            [client, 'DENIED_HOUSEHOLD_ACTIVITY', { personId: CHILD, programId: 7, severity: 'CRITICAL', reason: "The household was denied while this person still holds a place in, volunteers on or leads this program." }],
            [client, 'DENIED_HOUSEHOLD_ACTIVITY', { personId: LEAD, programId: 8, severity: 'CRITICAL', reason: "The household was denied while this person still holds a place in, volunteers on or leads this program." }],
            [client, 'DENIED_HOUSEHOLD_ACTIVITY', { personId: LEAD, programId: 9, severity: 'CRITICAL', reason: "The household was denied while this person still holds a place in, volunteers on or leads this program." }],
        ]);
        expect(outcome.boardItemIds).toHaveLength(3);
        for (const write of [
            tx.programParticipant.update, tx.programParticipant.updateMany, tx.programParticipant.delete, tx.programParticipant.deleteMany,
            tx.programVolunteer.delete, tx.programVolunteer.deleteMany,
            tx.program.update, tx.program.updateMany, tx.programInstance.update, tx.programInstance.updateMany,
        ]) {
            expect(write).not.toHaveBeenCalled();
        }
    });

    it('asks only for live people\'s pending or active enrollments in programs not yet finished', async () => {
        const { tx, client } = fakeTx({ adults: [], reviews: [] });
        await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(tx.programParticipant.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { personId: { in: [LEAD, CHILD] }, program: { phase: { not: 'FINISHED' } }, status: { not: 'WITHDRAWN' } },
        }));
        expect(tx.person.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { householdId: DENIED_HH },
        }));
    });

    it('reports only rows it newly opened, so a re-raise stays quiet', async () => {
        recordException.mockResolvedValue(null);
        const { client } = fakeTx({ adults: [], reviews: [], enrollments: [{ personId: CHILD, programId: 7 }] });
        const outcome = await applyHouseholdDenial(client, DENIED_HH, actor);
        expect(outcome.boardItemIds).toEqual([]);
    });
});

describe('notifyBoardOfDenial', () => {
    function db(row: { id: number } | null) {
        return {
            person: { findMany: jest.fn().mockResolvedValue([{ id: LEAD }, { id: CHILD }]) },
            paymentException: { findFirst: jest.fn().mockResolvedValue(row) },
        };
    }

    beforeEach(() => notifyBoard.mockReset());

    it('writes the board email once, through the client it is given, when the denial left an open program tie', async () => {
        notifyBoard.mockResolvedValue([501]);
        const client = db({ id: 77 });
        await expect(notifyBoardOfDenial(client as unknown as DbClient, DENIED_HH)).resolves.toEqual([501]);
        expect(client.paymentException.findFirst).toHaveBeenCalledWith(expect.objectContaining({
            where: { kind: 'DENIED_HOUSEHOLD_ACTIVITY', programId: { not: null }, status: { not: 'RESOLVED' }, personId: { in: [LEAD, CHILD] } },
        }));
        expect(notifyBoard).toHaveBeenCalledTimes(1);
        expect(notifyBoard).toHaveBeenCalledWith(client, 'DENIED_HOUSEHOLD_ACTIVITY', 'CRITICAL', 77);
    });

    it('sends nothing when the denial left the board nothing to remove', async () => {
        await expect(notifyBoardOfDenial(db(null) as unknown as DbClient, DENIED_HH)).resolves.toEqual([]);
        expect(notifyBoard).not.toHaveBeenCalled();
    });
});
