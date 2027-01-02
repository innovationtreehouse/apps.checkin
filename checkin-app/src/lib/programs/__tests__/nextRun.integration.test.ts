/**
 * @jest-environment node
 */
/**
 * "Start next run" against real Postgres: each refusal leaves no next run behind,
 * and a start copies the run's settings and staff, links it to the run it follows,
 * notifies the leader and opens the staff's agreements.
 */
import { POST } from '@/app/api/programs/[id]/next-run/route';
import { startNextRun, type NextRunForm } from '@/lib/programs/nextRun';
import { lapsedCheckMessage } from '@/lib/programs/copy';
import { PRICE_INVALID, PROGRAM_FREE_WITH_PRICE, PROGRAM_PRICE_REQUIRED } from '@/lib/programs/rules/programPrice';
import { PROGRAM_NAME_TAKEN, programNameFields } from '@/lib/programs/nameKey';
import { programYearsTouched } from '@/lib/programYear';
import { SELF_GRANT_REFUSAL_MESSAGE, SELF_GRANT_REFUSAL_TABLE } from '@/lib/membership/selfGrantGuard';
import { CHECK_ACKNOWLEDGEMENT_CODE } from '@/lib/membership/positionCheckCode';
import { emailAfterAssignment } from '@/lib/membership/positionCheck';
import { openPersonAgreementOnEngage } from '@/lib/membership/personAgreementTriggers';
import { deliverOutbox } from '@/lib/emailOutbox';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { signedIn } from '@/test-helpers/signedIn';
import { deletePeopleWithDependents } from '@/test-helpers/membershipCleanup';
import { recordSentBack, undecidedRejectionReview, UNDECIDED_REJECTIONS } from '@/test-helpers/undecidedRejection';
import prisma from '@/lib/prisma';
import type { NextRequest } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { fixtureClient } from '@/lib/dev/fixtureClient';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ ...jest.requireActual('@/lib/emailOutbox'), deliverOutbox: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    ...jest.requireActual('@/lib/membership/personAgreementTriggers'),
    openPersonAgreementOnEngage: jest.fn().mockResolvedValue(null),
}));
jest.mock('@/lib/membership/positionCheck', () => ({
    ...jest.requireActual('@/lib/membership/positionCheck'),
    emailAfterAssignment: jest.fn().mockResolvedValue(undefined),
}));

const TAG = 'next-run-test';
const BOUNDARY = new Date('2000-09-01T00:00:00Z');
const PREVIOUS = { startAt: new Date('2099-01-01'), endAt: new Date('2099-03-31') };
const YEAR = programYearsTouched(BOUNDARY, PREVIOUS.startAt, PREVIOUS.endAt)[0];
const NEXT_DATES = { startAt: '2099-04-01', endAt: '2099-06-30' };
const ACROSS_BOUNDARY = { startAt: '2099-08-01', endAt: '2099-10-31' };

let restoreBoardSettings: () => Promise<void>;
let seq = 0;
let board: { id: number; householdId: number };
let runLeader: { id: number };

async function person(fields: { householdId?: number; checked?: boolean } = {}) {
    seq += 1;
    const householdId = fields.householdId ?? (await prisma.household.create({ data: { name: `${TAG} HH ${seq}` } })).id;
    return fixtureClient.person.create({
        data: {
            ...signedIn(),
            email: `p${seq}-${TAG}@example.com`,
            name: `Person ${seq}`,
            householdId,
            isHouseholdLead: fields.householdId === undefined,
            dateOfBirth: new Date('1985-04-01'),
            lastBackgroundCheck: fields.checked === false ? null : new Date(),
        },
        select: { id: true, householdId: true },
    });
}

type Staff = { leadMentorId?: number; administrators?: number[]; volunteers?: { personId: number; isCore: boolean }[] };

/** A finished run with these staff, named and keyed like any program. */
async function previousRun(staff: Staff = {}, settings: { orgMemberOnly?: boolean } = {}) {
    seq += 1;
    const run = await prisma.program.create({
        data: { ...programNameFields(`${TAG} run ${seq}`), appliesToYear: YEAR, ...PREVIOUS, phase: 'FINISHED', leadMentorId: staff.leadMentorId ?? runLeader.id, ...settings },
    });
    for (const personId of staff.administrators ?? []) await prisma.programAdministrator.create({ data: { programId: run.id, personId } });
    for (const v of staff.volunteers ?? []) await prisma.programVolunteer.create({ data: { programId: run.id, ...v } });
    return run;
}

const free: NextRunForm = { ...NEXT_DATES, free: true };
const start = (previousId: number, form: NextRunForm, actor = { id: board.id, isBoardMember: true }) => startNextRun(previousId, form, actor);
const nextRuns = (previousId: number) => prisma.program.findMany({ where: { previousRunId: previousId } });

async function wipe() {
    await prisma.emailOutbox.deleteMany({ where: { OR: [{ recipient: { contains: TAG } }, { about: { contains: TAG } }] } });
    const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
    const ids = people.map((p) => p.id);
    const programs = (await prisma.program.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    await prisma.auditLog.deleteMany({
        where: { OR: [
            { actorId: { in: ids } },
            { tableName: { in: ['ProgramVolunteer', 'ProgramAdministrator', 'BG_CHECK_ACKNOWLEDGED'] }, affectedEntityId: { in: ids } },
            { tableName: 'Program', affectedEntityId: { in: programs } },
        ] },
    });
    await prisma.programVolunteer.deleteMany({ where: { programId: { in: programs } } });
    await prisma.programAdministrator.deleteMany({ where: { programId: { in: programs } } });
    await prisma.program.updateMany({ where: { id: { in: programs } }, data: { previousRunId: null } });
    await prisma.program.deleteMany({ where: { id: { in: programs } } });
    await deletePeopleWithDependents(fixtureClient, { id: { in: ids } });
    await prisma.household.deleteMany({ where: { OR: [{ id: { in: people.map((p) => p.householdId) } }, { name: { contains: TAG } }] } });
}

beforeAll(async () => {
    restoreBoardSettings = await snapshotBoardSettings();
    const data = { bgRecheckMonths: 27, orgMembershipYearBoundary: BOUNDARY };
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await wipe();
    board = await person();
    await prisma.person.update({ where: { id: board.id }, data: { isBoardMember: true } });
    runLeader = await person();
});

afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

beforeEach(() => jest.clearAllMocks());

describe('starting the next run is refused', () => {
    it('when the run already has a next run', async () => {
        const previous = await previousRun();
        await prisma.program.create({ data: { ...programNameFields(`${TAG} existing next ${seq}`), appliesToYear: YEAR, startAt: new Date('2099-04-01'), endAt: new Date('2099-06-30'), previousRunId: previous.id, leadMentorId: runLeader.id } });

        await expect(start(previous.id, free)).rejects.toMatchObject({ status: 409, message: 'This run already has a next run.' });
        expect(await nextRuns(previous.id)).toHaveLength(1);
    });

    it('when the run keeps its own name in the same membership year', async () => {
        const previous = await previousRun();
        await expect(start(previous.id, free)).rejects.toMatchObject({ status: 409, message: `${PROGRAM_NAME_TAKEN} Give the next run its own name.` });
        expect(await nextRuns(previous.id)).toHaveLength(0);
    });

    it('when another program in that membership year has the name', async () => {
        const other = await previousRun();
        const previous = await previousRun();
        await expect(start(previous.id, { ...free, name: ` ${other.name.toUpperCase()} ` }))
            .rejects.toMatchObject({ status: 409, message: `${PROGRAM_NAME_TAKEN} Give the next run its own name.` });
        expect(await nextRuns(previous.id)).toHaveLength(0);
    });

    it.each<[string, NextRunForm, string]>([
        ['Free with a price', { free: true, orgMemberPrice: 10 }, PROGRAM_FREE_WITH_PRICE],
        ['neither Free nor priced', {}, PROGRAM_PRICE_REQUIRED],
        ['Free as text rather than true', { free: 'true' }, PROGRAM_PRICE_REQUIRED],
        ['only the member price on a run open to non-members', { orgMemberPrice: 10 }, PROGRAM_PRICE_REQUIRED],
        ['only the non-member price', { nonOrgMemberPrice: 20 }, PROGRAM_PRICE_REQUIRED],
        ['below $0', { orgMemberPrice: '-5', nonOrgMemberPrice: '20' }, PRICE_INVALID],
        ['text', { orgMemberPrice: 'abc', nonOrgMemberPrice: '20' }, PRICE_INVALID],
    ])('for a price that is %s', async (_, price, message) => {
        const previous = await previousRun();
        await expect(start(previous.id, { ...NEXT_DATES, name: `${TAG} priced ${seq}`, ...price })).rejects.toMatchObject({ status: 400, message });
        expect(await nextRuns(previous.id)).toHaveLength(0);
    });

    it.each<[string, NextRunForm, string]>([
        ['no start date', { endAt: NEXT_DATES.endAt }, 'Start date is required'],
        ['no end date', { startAt: NEXT_DATES.startAt }, 'End date is required'],
        ['an unreadable start date', { startAt: 'not a date', endAt: NEXT_DATES.endAt }, 'Invalid start date'],
        ['an unreadable end date', { startAt: NEXT_DATES.startAt, endAt: 'not a date' }, 'Invalid end date'],
        ['a start after the end', { startAt: NEXT_DATES.endAt, endAt: NEXT_DATES.startAt }, 'Start date must be on or before the end date'],
    ])('for %s', async (_, dates, message) => {
        const previous = await previousRun();
        await expect(start(previous.id, { free: true, name: `${TAG} dated ${seq}`, ...dates })).rejects.toMatchObject({ status: 400, message });
        expect(await nextRuns(previous.id)).toHaveLength(0);
    });
});

describe('dates that cross the membership year boundary', () => {
    const years = programYearsTouched(BOUNDARY, new Date(ACROSS_BOUNDARY.startAt), new Date(ACROSS_BOUNDARY.endAt));

    it('touch two membership years', () => {
        expect(years).toHaveLength(2);
    });

    it.each([['without', {}], ['with', { appliesToYear: years[1] }]])('are refused to a caller off the Board %s a stated year', async (_, stated) => {
        const previous = await previousRun();
        await expect(start(previous.id, { ...ACROSS_BOUNDARY, free: true, name: `${TAG} across ${seq}`, ...stated }, { id: board.id, isBoardMember: false }))
            .rejects.toMatchObject({ status: 403 });
        expect(await nextRuns(previous.id)).toHaveLength(0);
    });

    it('take the year a Board member states', async () => {
        const previous = await previousRun();
        const { programId } = await start(previous.id, { ...ACROSS_BOUNDARY, free: true, name: `${TAG} across ${seq}`, appliesToYear: years[1] });
        expect(await prisma.program.findUniqueOrThrow({ where: { id: programId }, select: { appliesToYear: true, previousRunId: true } }))
            .toEqual({ appliesToYear: years[1], previousRunId: previous.id });
    });
});

describe('a Board member copying their own household onto the staff', () => {
    const refusals = () => prisma.auditLog.count({ where: { tableName: SELF_GRANT_REFUSAL_TABLE, actorId: board.id } });

    it.each<[string, () => Promise<Staff>]>([
        ['as the leader', async () => ({ leadMentorId: board.id })],
        ['as an administrator', async () => ({ administrators: [(await person({ householdId: board.householdId })).id] })],
        ['as a volunteer', async () => ({ volunteers: [{ personId: board.id, isCore: false }] })],
        ['as a household member who volunteers', async () => ({ volunteers: [{ personId: (await person({ householdId: board.householdId })).id, isCore: true }] })],
    ])('is refused %s', async (_, staff) => {
        const previous = await previousRun(await staff());
        const before = await refusals();
        await expect(start(previous.id, { ...free, name: `${TAG} self ${seq}` })).rejects.toMatchObject({ status: 403, message: SELF_GRANT_REFUSAL_MESSAGE });
        expect(await nextRuns(previous.id)).toHaveLength(0);
        expect(await refusals()).toBe(before + 1);
    });
});

describe('volunteers with a lapsed background check', () => {
    async function runWithLapsedVolunteers() {
        const lapsed = [await person({ checked: false }), await person({ checked: false })];
        const current = await person();
        const previous = await previousRun({ volunteers: [...lapsed, current].map((p) => ({ personId: p.id, isCore: false })) });
        return { previous, lapsed, current };
    }

    it('hold the start until acknowledged, with a warning that counts them', async () => {
        const { previous } = await runWithLapsedVolunteers();
        await expect(start(previous.id, { ...free, name: `${TAG} lapsed ${seq}` }))
            .rejects.toMatchObject({ status: 409, message: lapsedCheckMessage(2), code: CHECK_ACKNOWLEDGEMENT_CODE });
        expect(await nextRuns(previous.id)).toHaveLength(0);
    });

    it.each(UNDECIDED_REJECTIONS)('leave out of the count a volunteer with a current check and an undecided rejection (%s)', async (rejection) => {
        const { previous, current } = await runWithLapsedVolunteers();
        const review = await fixtureClient.orgMembershipProcess.create({ data: undecidedRejectionReview(current.id, rejection) });
        if (rejection === 'sent back') await recordSentBack(fixtureClient, review.id, current.id);
        await expect(start(previous.id, { ...free, name: `${TAG} lapsed ${seq}` }))
            .rejects.toMatchObject({ status: 409, message: lapsedCheckMessage(2), code: CHECK_ACKNOWLEDGEMENT_CODE });
    });

    it('are copied once acknowledged, and each is emailed how to start a check', async () => {
        const { previous, lapsed, current } = await runWithLapsedVolunteers();
        const { programId } = await start(previous.id, { ...free, name: `${TAG} lapsed ${seq}`, acknowledgeCheck: true });

        const copied = await prisma.programVolunteer.findMany({ where: { programId }, select: { personId: true }, orderBy: { personId: 'asc' } });
        expect(copied.map((v) => v.personId)).toEqual([...lapsed, current].map((p) => p.id).sort((a, b) => a - b));
        const acks = await prisma.auditLog.findMany({ where: { tableName: 'BG_CHECK_ACKNOWLEDGED', affectedEntityId: { in: [...lapsed, current].map((p) => p.id) } }, select: { id: true, affectedEntityId: true } });
        expect(acks.map((a) => a.affectedEntityId).sort((a, b) => a - b)).toEqual(lapsed.map((p) => p.id).sort((a, b) => a - b));
        expect(jest.mocked(emailAfterAssignment).mock.calls.map(([ids]) => ids).sort()).toEqual(acks.map((a) => [a.id]).sort());
    });
});

describe('the route', () => {
    const post = (programId: number, body: unknown) => POST(
        new Request(`http://localhost/api/programs/${programId}/next-run`, { method: 'POST', body: JSON.stringify(body) }) as unknown as NextRequest,
        { params: Promise.resolve({ id: String(programId) }) },
    );
    const signedInAs = (id: number, roles: { isSysadmin: boolean; isBoardMember: boolean }) =>
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id, ...roles } });

    it('lets a sysadmin off the Board start the next run', async () => {
        const sysadmin = await person();
        await prisma.person.update({ where: { id: sysadmin.id }, data: { isSysadmin: true } });
        signedInAs(sysadmin.id, { isSysadmin: true, isBoardMember: false });
        const previous = await previousRun();

        expect((await post(previous.id, { ...free, name: `${TAG} sysadmin ${seq}` })).status).toBe(200);
        expect(await nextRuns(previous.id)).toHaveLength(1);
    });

    it('refuses someone who is neither on the Board nor a sysadmin', async () => {
        const member = await person();
        signedInAs(member.id, { isSysadmin: false, isBoardMember: false });
        const previous = await previousRun();

        expect((await post(previous.id, { ...free, name: `${TAG} member ${seq}` })).status).toBe(403);
        expect(await nextRuns(previous.id)).toHaveLength(0);
    });
});

describe('a start', () => {
    it('copies the settings and staff, links the run and engages the staff', async () => {
        const leader = await person();
        const administrator = await person();
        const core = await person();
        const plain = await person();
        const previous = await previousRun({
            leadMentorId: leader.id,
            administrators: [administrator.id],
            volunteers: [{ personId: core.id, isCore: true }, { personId: plain.id, isCore: false }],
        });
        await prisma.program.update({
            where: { id: previous.id },
            data: {
                minAge: 8, maxAge: 14, publiclyVisible: true, maxParticipants: 12, announceOnOpen: true,
                reservationsEnabled: true, ongoing: true, confirmationReminderDays: [7, 2],
                orgMemberPriceCents: 500, nonOrgMemberPriceCents: 900, enrollmentStatus: 'OPEN', offSaleAt: new Date('2099-03-01'),
            },
        });
        const name = `${TAG} copy ${seq}`;

        const result = await start(previous.id, { ...NEXT_DATES, name, orgMemberPrice: '10.00', nonOrgMemberPrice: 20 });

        expect(result.notice).toBe('Run Sync to Shopify once the run is ready to go on sale.');
        const run = await prisma.program.findUniqueOrThrow({ where: { id: result.programId } });
        expect(run).toMatchObject({
            name, previousRunId: previous.id, leadMentorId: leader.id, appliesToYear: YEAR,
            startAt: new Date(NEXT_DATES.startAt), endAt: new Date(NEXT_DATES.endAt),
            minAge: 8, maxAge: 14, orgMemberOnly: false, publiclyVisible: true, maxParticipants: 12, announceOnOpen: true,
            reservationsEnabled: true, ongoing: true, confirmationReminderDays: [7, 2],
            orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 2000,
            phase: 'PLANNING', enrollmentStatus: 'CLOSED', offSaleAt: null, confirmationRemindersSetAt: null,
        });
        expect(await prisma.programAdministrator.findMany({ where: { programId: run.id }, select: { personId: true } })).toEqual([{ personId: administrator.id }]);
        expect(await prisma.programVolunteer.findMany({ where: { programId: run.id }, select: { personId: true, isCore: true }, orderBy: { personId: 'asc' } }))
            .toEqual([{ personId: core.id, isCore: true }, { personId: plain.id, isCore: false }]);
        expect(await prisma.auditLog.count({ where: { action: 'CREATE', tableName: 'Program', affectedEntityId: run.id, actorId: board.id } })).toBe(1);

        const emails = await prisma.emailOutbox.findMany({ where: { about: { contains: name } }, select: { templateKey: true, idempotencyKey: true, status: true }, orderBy: { id: 'asc' } });
        expect(emails).toEqual([
            { templateKey: 'program.assignment', idempotencyKey: `program-created:${run.id}`, status: 'PENDING' },
            { templateKey: 'program.coreVolunteerAdded', idempotencyKey: `core-volunteer-added:${run.id}:${core.id}:copied`, status: 'PENDING' },
        ]);
        expect(deliverOutbox).toHaveBeenCalledWith(expect.arrayContaining([expect.any(Number), expect.any(Number)]));
        expect(jest.mocked(openPersonAgreementOnEngage).mock.calls.map(([id]) => id).sort((a, b) => a - b))
            .toEqual([leader.id, administrator.id, core.id, plain.id].sort((a, b) => a - b));
        expect(emailAfterAssignment).not.toHaveBeenCalled();
    });

    it('leaves out a volunteer and an administrator of an archived household, and counts them in the notice', async () => {
        const [keptAdministrator, keptVolunteer, archivedAdministrator, archivedVolunteer] = [await person(), await person(), await person(), await person()];
        const previous = await previousRun({
            administrators: [keptAdministrator.id, archivedAdministrator.id],
            volunteers: [keptVolunteer, archivedVolunteer].map((p) => ({ personId: p.id, isCore: false })),
        });
        await prisma.household.updateMany({
            where: { id: { in: [archivedAdministrator.householdId, archivedVolunteer.householdId] } },
            data: { archivedAt: new Date() },
        });

        const { programId, notice } = await start(previous.id, { ...free, name: `${TAG} archived ${seq}` });

        expect(await prisma.programAdministrator.findMany({ where: { programId }, select: { personId: true } })).toEqual([{ personId: keptAdministrator.id }]);
        expect(await prisma.programVolunteer.findMany({ where: { programId }, select: { personId: true } })).toEqual([{ personId: keptVolunteer.id }]);
        expect(notice).toBe('1 volunteer was not copied because their household is archived. 1 administrator was not copied because their household is archived.');
    });

    it('copies a core volunteer who is not a known adult as an ordinary volunteer, and counts them in the notice', async () => {
        const adult = await person();
        const unknownAge = await person();
        await prisma.person.update({ where: { id: unknownAge.id }, data: { dateOfBirth: null } });
        const previous = await previousRun({ volunteers: [adult, unknownAge].map((p) => ({ personId: p.id, isCore: true })) });

        const { programId, notice } = await start(previous.id, { ...free, name: `${TAG} unknown age ${seq}` });

        expect(await prisma.programVolunteer.findMany({ where: { programId }, select: { personId: true, isCore: true }, orderBy: { personId: 'asc' } }))
            .toEqual([{ personId: adult.id, isCore: true }, { personId: unknownAge.id, isCore: false }]);
        expect(notice).toBe('1 core volunteer was copied as a plain volunteer: a core volunteer must be an adult.');
    });

    it('needs only the member price for a members-only run, and saves it as the full price too', async () => {
        const previous = await previousRun({}, { orgMemberOnly: true });
        const { programId, notice } = await start(previous.id, { ...NEXT_DATES, name: `${TAG} members ${seq}`, orgMemberPrice: 10 });
        expect(await prisma.program.findUniqueOrThrow({ where: { id: programId }, select: { orgMemberPriceCents: true, nonOrgMemberPriceCents: true } }))
            .toEqual({ orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 1000 });
        expect(notice).toBe('Run Sync to Shopify once the run is ready to go on sale.');
    });

    it.each([
        ['keeps a full price that was sent', { orgMemberPrice: 10, nonOrgMemberPrice: 20 }, { orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 2000 }],
        ['stays free when marked free', { free: true }, { orgMemberPriceCents: null, nonOrgMemberPriceCents: null }],
    ])('on a members-only run %s', async (_label, price, saved) => {
        const previous = await previousRun({}, { orgMemberOnly: true });
        const { programId } = await start(previous.id, { ...NEXT_DATES, name: `${TAG} members ${seq}`, ...price });
        expect(await prisma.program.findUniqueOrThrow({ where: { id: programId }, select: { orgMemberPriceCents: true, nonOrgMemberPriceCents: true } })).toEqual(saved);
    });
});
