/**
 * @jest-environment node
 *
 * A lead's attendance correction: the target guard (a withdrawn person can be
 * corrected only for a session that started before they left) and the detach audit.
 */

import prisma from '@/lib/prisma';
import { manualEditAttendance, type EventEditContext } from '@/lib/programs/events';
import { ArchivedHouseholdError } from '@/lib/household/archiveGuard';

interface EnrollmentRow {
    status: string;
    endedAt: Date | null;
}

interface GuardWhere {
    OR: [{ status: { not: string } }, { status: string; endedAt: { gt: Date } }];
}

let enrollment: EnrollmentRow | null;

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        programParticipant: { findFirst: jest.fn() },
        programVolunteer: { findFirst: jest.fn() },
        $transaction: jest.fn(),
    },
}));

// The archived-household guard has its own tests; here every household is live.
jest.mock('@/lib/household/archiveGuard', () => ({
    ...jest.requireActual('@/lib/household/archiveGuard'),
    lockLiveHouseholdsOf: jest.fn(),
}));

const SESSION_START = new Date('2026-06-10T18:00:00Z');
const ctx = {
    event: { id: 5, programId: 3, startAt: SESSION_START, endAt: new Date('2026-06-10T20:00:00Z') },
    actorId: 1,
    isSysAdminOrBoard: false,
    isLeadMentor: true,
    isCoreVolunteer: false,
} as unknown as EventEditContext;

const correct = () => manualEditAttendance(ctx, { personId: 2, status: 'Absent' });

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.programVolunteer.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.$transaction as jest.Mock).mockResolvedValue(null);
    // Applies the query's status and endedAt conditions to the one stored row.
    (prisma.programParticipant.findFirst as jest.Mock).mockImplementation(async ({ where }: { where: GuardWhere }) => {
        if (!enrollment) return null;
        const [enrolled, leftAfter] = where.OR;
        const matches = enrollment.status !== enrolled.status.not
            || (enrollment.status === leftAfter.status && enrollment.endedAt !== null && enrollment.endedAt > leftAfter.endedAt.gt);
        return matches ? { personId: 2 } : null;
    });
});

it('corrects someone currently enrolled', async () => {
    enrollment = { status: 'ACTIVE', endedAt: null };
    expect((await correct()).ok).toBe(true);
});

it('corrects someone who withdrew after the session started', async () => {
    enrollment = { status: 'WITHDRAWN', endedAt: new Date('2026-06-20T00:00:00Z') };
    expect((await correct()).ok).toBe(true);
});

it('refuses someone who withdrew before the session started', async () => {
    enrollment = { status: 'WITHDRAWN', endedAt: new Date('2026-06-01T00:00:00Z') };
    expect(await correct()).toMatchObject({ ok: false, refusal: 'invalid' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
});

it('refuses someone with no enrollment', async () => {
    enrollment = null;
    expect(await correct()).toMatchObject({ ok: false, refusal: 'invalid' });
});

it('records the arrival and departure source of a detached badged visit', async () => {
    enrollment = { status: 'ACTIVE', endedAt: null };
    const visit = {
        id: 9, arrivedAt: new Date('2026-06-10T18:05:00Z'), departedAt: new Date('2026-06-10T19:55:00Z'),
        arrivedVia: 'SCANNER', departedVia: 'FACILITY_CLOSE',
    };
    const createMany = jest.fn();
    const tx = {
        $executeRaw: jest.fn(),
        visit: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([visit]), updateMany: jest.fn() },
        auditLog: { createMany },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));

    expect((await correct()).ok).toBe(true);
    expect(createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({
            action: 'EDIT',
            oldData: {
                arrivedAt: visit.arrivedAt, departedAt: visit.departedAt,
                arrivedVia: 'SCANNER', departedVia: 'FACILITY_CLOSE',
                associatedEventId: 5,
            },
            newData: {
                associatedEventId: null, type: 'lead_attendance_correction', status: 'Absent',
                significance: { score: 0, flagged: false },
            },
        })],
    });
});

it('scores the Present mark that links a covering badged visit', async () => {
    enrollment = { status: 'ACTIVE', endedAt: null };
    const visit = {
        id: 9, associatedEventId: null, arrivedAt: new Date('2026-06-10T18:05:00Z'), departedAt: new Date('2026-06-10T19:55:00Z'),
        arrivedVia: 'SCANNER', departedVia: 'SCANNER',
    };
    const create = jest.fn();
    const tx = {
        $executeRaw: jest.fn(),
        visit: { findMany: jest.fn().mockResolvedValue([visit]), update: jest.fn() },
        auditLog: { create },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));

    const present = await manualEditAttendance(ctx, {
        personId: 2, status: 'Present', arrivedAt: '2026-06-10T18:00:00Z', departedAt: '2026-06-10T20:00:00Z',
    });
    expect(present.ok).toBe(true);
    expect(tx.visit.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { associatedEventId: 5 } });
    expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({
            action: 'EDIT',
            newData: {
                associatedEventId: 5, type: 'lead_attendance_correction', status: 'Present',
                significance: { score: 0, flagged: false },
            },
        }),
    });
});

describe('a Present mark that creates a visit', () => {
    const markPresent = async (otherVisits: unknown[]) => {
        enrollment = { status: 'ACTIVE', endedAt: null };
        const tx = {
            $executeRaw: jest.fn(),
            visit: {
                findMany: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(otherVisits),
                create: jest.fn().mockResolvedValue({ id: 21 }),
            },
            auditLog: { create: jest.fn() },
        };
        (prisma.$transaction as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
        const result = await manualEditAttendance(ctx, {
            personId: 2, status: 'Present', arrivedAt: '2026-06-10T18:00:00Z', departedAt: '2026-06-10T20:00:00Z',
        });
        expect(result.ok).toBe(true);
        expect(tx.visit.create).toHaveBeenCalled();
        return tx.auditLog.create.mock.calls[0][0].data;
    };

    it('scores it 0, not flagged, when it overlaps nothing closed', async () => {
        const audit = await markPresent([]);
        expect(audit.action).toBe('CREATE');
        expect(audit.newData).toMatchObject({ type: 'lead_attendance_correction', significance: { score: 0, flagged: false } });
        expect(audit.newData).not.toHaveProperty('overlapsVisitIds');
    });

    it('flags it when it overlaps a closed visit', async () => {
        const audit = await markPresent([
            { id: 13, arrivedAt: new Date('2026-06-10T19:00:00Z'), departedAt: new Date('2026-06-10T21:00:00Z') },
        ]);
        expect(audit.newData).toMatchObject({ significance: { score: 0, flagged: true }, overlapsVisitIds: [13] });
    });
});

describe('the outcome a mark answers with', () => {
    const onSession = {
        id: 9, associatedEventId: 5, arrivedAt: new Date('2026-06-10T18:05:00Z'), departedAt: new Date('2026-06-10T19:55:00Z'),
        arrivedVia: 'SCANNER', departedVia: 'SCANNER',
    };
    const mark = (status: string, visits: unknown[]) => {
        enrollment = { status: 'ACTIVE', endedAt: null };
        const tx = {
            $executeRaw: jest.fn(),
            visit: {
                // The mark's own read, then the overlap check's.
                findMany: jest.fn().mockResolvedValueOnce(visits).mockResolvedValueOnce([]),
                update: jest.fn().mockResolvedValue({ id: 9 }), updateMany: jest.fn(), create: jest.fn().mockResolvedValue({ id: 21 }),
            },
            auditLog: { create: jest.fn(), createMany: jest.fn() },
        };
        (prisma.$transaction as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
        return manualEditAttendance(ctx, { personId: 2, status, arrivedAt: '2026-06-10T18:00:00Z', departedAt: '2026-06-10T20:00:00Z' });
    };

    it.each([
        ['left_open', 'an open visit on the session', [{ ...onSession, departedAt: null, departedVia: null }]],
        ['linked', 'an unlinked visit covering the session', [{ ...onSession, associatedEventId: null }]],
        ['corrected', 'a closed visit on the session', [onSession]],
        ['created', 'no visit', []],
    ])('Present is %s with %s', async (outcome, _case, visits) => {
        expect(await mark('Present', visits)).toEqual({ ok: true, value: { outcome } });
    });

    it('Absent has none', async () => {
        expect(await mark('Absent', [onSession])).toEqual({ ok: true, value: {} });
    });
});

it.each([
    ['a departure before the arrival', '2026-06-10T17:00:00Z', 'Departure time must be after arrival time'],
    ['a visit longer than 24 hours', '2026-06-11T18:00:01Z', 'A visit cannot be longer than 24 hours.'],
])('refuses a Present mark with %s before taking the lock', async (_case, departedAt, message) => {
    enrollment = { status: 'ACTIVE', endedAt: null };
    const result = await manualEditAttendance(ctx, { personId: 2, status: 'Present', arrivedAt: '2026-06-10T18:00:00Z', departedAt });
    expect(result).toMatchObject({ ok: false, refusal: 'invalid', message });
    expect(prisma.$transaction).not.toHaveBeenCalled();
});

it('refuses a correction for someone in an archived household', async () => {
    enrollment = { status: 'ACTIVE', endedAt: null };
    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new ArchivedHouseholdError());
    expect(await correct()).toMatchObject({ ok: false, refusal: 'conflict', message: expect.stringContaining('archived') });
});

it('fails, rather than reporting the mark saved, when the write breaks', async () => {
    enrollment = { status: 'ACTIVE', endedAt: null };
    (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error('connection lost'));
    await expect(correct()).rejects.toThrow('connection lost');
});

it.each([
    ['no status', { personId: 2 }, 'Missing required fields'],
    ['a Present mark with no arrival time', { personId: 2, status: 'Present', departedAt: '2026-06-10T19:55:00Z' }, 'Arrival time is required for Present status'],
])('refuses %s, writing nothing', async (_label, correction, message) => {
    enrollment = { status: 'ACTIVE', endedAt: null };
    expect(await manualEditAttendance(ctx, correction)).toMatchObject({ ok: false, refusal: 'invalid', message });
    expect(prisma.$transaction).not.toHaveBeenCalled();
});
