/**
 * @jest-environment node
 *
 * What GET /api/membership-ops/applications tells the page about who recorded a signature,
 * and about the audit history its buttons depend on.
 */
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import prisma from '@/lib/prisma';
import { GET } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        orgMembershipProcess: { findMany: jest.fn() },
        orgMembership: { findMany: jest.fn().mockResolvedValue([]) },
        person: { findUnique: jest.fn().mockResolvedValue({ householdId: 7 }) },
        auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    },
}));

const signedRow = (id: number, signatureSource: string | null) => ({
    id, kind: 'INITIAL', status: 'PENDING_PAYMENT', contractSignedAt: new Date('2026-01-02T00:00:00.000Z'), signatureSource, orgMembership: null,
});

it('tells the Board which signatures it recorded by hand, without the stored source', async () => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isBoardMember: true } });
    (prisma.orgMembershipProcess.findMany as jest.Mock).mockResolvedValue([
        signedRow(1, 'BOARD_RECORDED'), signedRow(2, 'ZOHO'), signedRow(3, 'GRANDFATHERED'), signedRow(4, null),
    ]);

    const res = await GET(new Request('http://localhost:4000/api/membership-ops/applications') as unknown as NextRequest);

    expect(res.status).toBe(200);
    const { processes } = await res.json();
    expect(processes.map((p: { id: number; boardRecordedSignature: boolean }) => [p.id, p.boardRecordedSignature])).toEqual([
        [1, true], [2, false], [3, false], [4, false],
    ]);
    for (const row of processes) expect(row).not.toHaveProperty('signatureSource');
});

describe('the facts read from audit history', () => {
    const auditRows = prisma.auditLog.findMany as jest.Mock;
    const processRow = (id: number, kind: string, status: string) => ({ id, kind, status, signatureSource: null, orgMembership: null });
    const audit = (affectedEntityId: number, oldData: object | null, newData: object) => ({ affectedEntityId, oldData, newData });
    const wrongPersonClose = (id: number) => audit(id, { status: 'BLOCKED' }, { status: 'ARCHIVED', action: 'closed: opened for the wrong person' });

    const read = async (rows: object[], history: object[], query = '') => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isBoardMember: true } });
        (prisma.orgMembershipProcess.findMany as jest.Mock).mockResolvedValue(rows);
        auditRows.mockClear();
        auditRows.mockResolvedValue(history);
        const res = await GET(new Request(`http://localhost:4000/api/membership-ops/applications${query}`) as unknown as NextRequest);
        return (await res.json()).processes as { id: number; closedAsWrongPerson: boolean; blockedByCheckReview: boolean; holdsRejection: boolean }[];
    };

    it('says which closed reviews were last closed as opened for the wrong person', async () => {
        const rows = await read(
            [processRow(1, 'PERSON_BG', 'ARCHIVED'), processRow(2, 'PERSON_BG', 'ARCHIVED'), processRow(3, 'INITIAL', 'ARCHIVED')],
            [wrongPersonClose(1), wrongPersonClose(2), audit(2, { status: 'ARCHIVED' }, { status: 'PENDING_BG_REVIEW', unarchived: true }), audit(2, { status: 'PENDING_BG_REVIEW' }, { status: 'ARCHIVED' })],
            '?archived=1',
        );
        expect(rows.map((r) => r.closedAsWrongPerson)).toEqual([true, false, false]);
    });

    it('does not say so of a review open again since', async () => {
        const [row] = await read([processRow(1, 'PERSON_BG', 'PENDING_BG_REVIEW')], [wrongPersonClose(1)]);
        expect(row.closedAsWrongPerson).toBe(false);
    });

    it('says which blocked applications a check review blocked, by the latest block', async () => {
        const byReview = { status: 'BLOCKED', reason: 'check review rejected', blockingReviewIds: [9] };
        const byAttestation = { status: 'BLOCKED', reason: 'reviewer reject' };
        const rows = await read(
            [processRow(1, 'INITIAL', 'BLOCKED'), processRow(2, 'INITIAL', 'BLOCKED'), processRow(3, 'PERSON_BG', 'BLOCKED')],
            [
                audit(1, { status: 'PENDING_PAYMENT' }, byAttestation), audit(1, { status: 'BLOCKED' }, { status: 'PENDING_PAYMENT' }), audit(1, { status: 'PENDING_PAYMENT' }, byReview),
                audit(2, { status: 'PENDING_PAYMENT' }, byReview), audit(2, { status: 'BLOCKED' }, { status: 'PENDING_PAYMENT' }), audit(2, { status: 'PENDING_PAYMENT' }, byAttestation),
                audit(3, { status: 'PENDING_BG_REVIEW' }, byAttestation),
            ],
        );
        expect(rows.map((r) => r.blockedByCheckReview)).toEqual([true, false, false]);
    });

    it('says which check reviews still carry a rejection', async () => {
        const rows = await read(
            [processRow(1, 'PERSON_BG', 'PENDING_BG_REVIEW'), processRow(2, 'PERSON_BG', 'PENDING_BG_REVIEW'), processRow(3, 'PERSON_BG', 'PENDING_BG_REVIEW')],
            [
                audit(1, { status: 'BLOCKED' }, { status: 'PENDING_BG_REVIEW', action: 'board reset' }),
                audit(2, { status: 'PENDING_BG_REVIEW' }, { status: 'PENDING_BG_REVIEW', action: 'board reset' }),
                audit(3, { status: 'BLOCKED', subjectPersonId: 5 }, { status: 'PENDING_BG_REVIEW', action: 'board reset', subjectPersonId: null }),
            ],
        );
        expect(rows.map((r) => r.holdsRejection)).toEqual([true, false, true]);
    });

    it('reads the history once for the whole list, only for the rows that need it', async () => {
        await read([processRow(1, 'PERSON_BG', 'PENDING_BG_REVIEW'), processRow(2, 'RENEWAL', 'BLOCKED'), processRow(3, 'INITIAL', 'PENDING_PAYMENT')], []);
        expect(auditRows).toHaveBeenCalledTimes(1);
        expect(auditRows.mock.calls[0][0].where).toEqual({ tableName: 'OrgMembershipProcess', affectedEntityId: { in: [1, 2] } });
    });

    it('sends each fact as false, and reads no history, when no row needs it', async () => {
        const [row] = await read([processRow(3, 'INITIAL', 'PENDING_PAYMENT')], []);
        expect(row).toMatchObject({ closedAsWrongPerson: false, blockedByCheckReview: false, holdsRejection: false });
        expect(auditRows).not.toHaveBeenCalled();
    });
});

it.each(['', '?archived=1'])("leaves out the check reviews of the viewer's own household, and keeps its applications (%s)", async (query) => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 1, isBoardMember: true } });
    const findMany = prisma.orgMembershipProcess.findMany as jest.Mock;
    findMany.mockReset().mockResolvedValueOnce([{ id: 31, kind: 'PERSON_BG' }, { id: 32, kind: 'INITIAL' }]).mockResolvedValueOnce([]);

    expect((await GET(new Request(`http://localhost:4000/api/membership-ops/applications${query}`) as unknown as NextRequest)).status).toBe(200);

    expect(findMany.mock.calls[1][0].where.AND[1]).toEqual({ id: { notIn: [31] } });
});
