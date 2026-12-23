/**
 * @jest-environment node
 */
import { enqueueLeaderChange, enqueueNewProgramLeader, enqueueRoleChanges, enqueueCoreVolunteerChange, enqueueCertifierChange } from '../changeNotices';
import type { DbClient } from '../db-client';

type Row = { templateKey: string; recipient: string; subject: string; html: string; about: string; idempotencyKey: string; status?: string; failureReason?: string };

/** A transaction client holding the outbox rows it is given and the people named here. */
function fakeTx(people: Record<number, { email: string | null; name: string }>) {
    const rows: Row[] = [];
    const tx = {
        person: { findUnique: jest.fn(async ({ where }: { where: { id: number } }) => people[where.id] ?? null) },
        emailTemplate: { findUnique: jest.fn(async () => null) },
        emailOutbox: {
            createMany: jest.fn(async ({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }) => {
                for (const d of data) if (!(skipDuplicates && rows.some((r) => r.idempotencyKey === d.idempotencyKey))) rows.push(d);
                return { count: data.length };
            }),
            findUniqueOrThrow: jest.fn(async ({ where }: { where: { idempotencyKey: string } }) => ({ id: rows.findIndex((r) => r.idempotencyKey === where.idempotencyKey) + 1 })),
        },
    };
    return { tx: tx as unknown as DbClient, rows };
}

const people = {
    7: { email: 'old@b.com', name: 'Old Holder' },
    9: { email: 'new@b.com', name: 'New Holder' },
    11: { email: null, name: 'No Address' },
};

describe('enqueueLeaderChange', () => {
    const program = { id: 42, name: 'FLL Team A' };

    it("writes the new leader's email with the program link and the previous leader's without, under keys naming the change", async () => {
        const { tx, rows } = fakeTx(people);
        expect(await enqueueLeaderChange(tx, program, 7, 9, 55)).toEqual([1, 2]);

        expect(rows).toEqual([
            expect.objectContaining({ recipient: 'new@b.com', subject: 'You now lead FLL Team A', idempotencyKey: 'program-leader-assigned:42:9:55', about: 'Program-leader email to New Holder: made leader of FLL Team A' }),
            expect.objectContaining({ recipient: 'old@b.com', subject: 'You no longer lead FLL Team A', idempotencyKey: 'program-leader-removed:42:7:55' }),
        ]);
        expect(rows[0].html).toContain('/program-ops/programs/42');
        expect(rows[0].html).not.toMatch(/Created|initialized|first couple of events/);
        expect(rows[1].html).toContain('Old Holder');
        expect(rows[1].html).not.toContain('/program-ops/programs/42');
    });

    it('writes nothing when the leader stays the same', async () => {
        const { tx, rows } = fakeTx(people);
        expect(await enqueueLeaderChange(tx, program, 7, 7, 55)).toEqual([]);
        expect(rows).toEqual([]);
    });
});

describe('enqueueNewProgramLeader', () => {
    it('writes the program-created email with a manage link, once per program', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueNewProgramLeader(tx, { id: 42, name: 'FLL Team A', leadMentorId: 9 });
        await enqueueNewProgramLeader(tx, { id: 42, name: 'FLL Team A', leadMentorId: 9 });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ recipient: 'new@b.com', subject: 'Your Innovation Treehouse Program has been Created!', idempotencyKey: 'program-created:42' });
        expect(rows[0].html).toContain('/program-ops/programs/42');
    });
});

describe('enqueueRoleChanges and enqueueCoreVolunteerChange', () => {
    const subjects = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.recipient, r.subject]));

    it('writes the email to a person granted a role, keyed by the change', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueRoleChanges(tx, [{ personId: 9, flag: 'isBackgroundCheckReviewer', on: true, changeId: 55 }]);
        expect(subjects(rows)).toEqual({ 'new@b.com': 'You now hold Background-check reviewer' });
        expect(rows[0]).toMatchObject({ idempotencyKey: 'role-change:55', about: 'Role-granted email to New Holder: Background-check reviewer granted' });
        expect(rows[0].html).toContain('New Holder');
    });

    it('writes both people when a role moves from one to the other', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueRoleChanges(tx, [
            { personId: 7, flag: 'isKeyholder', on: false, changeId: 55 },
            { personId: 9, flag: 'isKeyholder', on: true, changeId: 56 },
        ]);
        expect(subjects(rows)).toEqual({ 'old@b.com': 'You no longer hold Keyholder', 'new@b.com': 'You now hold Keyholder' });
    });

    it('writes a stuck email naming the person and the change when they have no address', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueRoleChanges(tx, [{ personId: 11, flag: 'isKeyholder', on: true, changeId: 57 }]);
        expect(rows).toEqual([expect.objectContaining({
            recipient: '', status: 'FAILED', failureReason: expect.stringMatching(/no email address/),
            about: 'Role-granted email to No Address: Keyholder granted',
        })]);
    });

    it('writes nothing when no role changed', async () => {
        const { tx, rows } = fakeTx(people);
        expect(await enqueueRoleChanges(tx, [])).toEqual([]);
        expect(rows).toEqual([]);
    });

    it('writes the email to a volunteer made core, with the program link', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueCoreVolunteerChange(tx, { id: 42, name: 'FLL Team A' }, 9, true, 55);
        expect(rows[0]).toMatchObject({ recipient: 'new@b.com', subject: 'You are now a core volunteer for FLL Team A', idempotencyKey: 'core-volunteer-added:42:9:55' });
        expect(rows[0].html).toContain('/program-ops/programs/42');
    });

    it('writes the email to a volunteer who stops being core', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueCoreVolunteerChange(tx, { id: 42, name: 'FLL Team A' }, 7, false, 55);
        expect(subjects(rows)).toEqual({ 'old@b.com': 'You are no longer a core volunteer for FLL Team A' });
    });
});

describe('enqueueCertifierChange', () => {
    it('writes the email to a person made certifier, naming the tool and what they can do', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueCertifierChange(tx, 'Table Saw', 9, true, 55);
        expect(rows).toEqual([expect.objectContaining({
            templateKey: 'tool.certifierAdded', recipient: 'new@b.com', subject: 'You are now a certifier on Table Saw',
            idempotencyKey: 'certifier-change:55', about: 'Tool-certifier email to New Holder: made certifier on Table Saw',
        })]);
        expect(rows[0].html).toMatch(/set other people.*levels on it/);
    });

    it('writes the email to a person who stops being certifier', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueCertifierChange(tx, 'Table Saw', 7, false, 56);
        expect(rows).toEqual([expect.objectContaining({
            templateKey: 'tool.certifierRemoved', recipient: 'old@b.com', subject: 'You are no longer a certifier on Table Saw',
            idempotencyKey: 'certifier-change:56', about: 'Tool-certifier-removed email to Old Holder: no longer certifier on Table Saw',
        })]);
    });

    it('writes a stuck email when the person has no address', async () => {
        const { tx, rows } = fakeTx(people);
        await enqueueCertifierChange(tx, 'Table Saw', 11, true, 57);
        expect(rows).toEqual([expect.objectContaining({ recipient: '', status: 'FAILED', failureReason: expect.stringMatching(/no email address/) })]);
    });
});
