/**
 * @jest-environment node
 */
/**
 * Two starts of the same program's next run at once, against real Postgres: one run
 * is created and the other caller is told it already exists.
 */
import { startNextRun } from '@/lib/programs/nextRun';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { fixtureProgramName } from '@/test-helpers/programName';
import { signedIn } from '@/test-helpers/signedIn';

jest.mock('@/lib/emailOutbox', () => ({ ...jest.requireActual('@/lib/emailOutbox'), deliverOutbox: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({
    ...jest.requireActual('@/lib/membership/personAgreementTriggers'),
    openPersonAgreementOnEngage: jest.fn().mockResolvedValue(null),
}));

const TAG = 'next-run-race';
let restoreBoardSettings: () => Promise<void> = async () => {};

const person = async (name: string) => fixtureClient.person.create({
    data: {
        ...signedIn(), name, email: `${name}-${TAG}@example.com`, isHouseholdLead: true, dateOfBirth: new Date('1985-04-01'), lastBackgroundCheck: new Date(),
        householdId: (await prisma.household.create({ data: { name: `${TAG} ${name}` } })).id,
    },
});

async function wipe() {
    await prisma.emailOutbox.deleteMany({ where: { OR: [{ recipient: { contains: TAG } }, { about: { contains: TAG } }] } });
    const people = (await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true } })).map((p) => p.id);
    await prisma.auditLog.deleteMany({ where: { actorId: { in: people } } });
    await prisma.program.updateMany({ where: { name: { contains: TAG } }, data: { previousRunId: null } });
    await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
    await prisma.person.deleteMany({ where: { id: { in: people } } });
    await prisma.household.deleteMany({ where: { name: { contains: TAG } } });
}

beforeAll(async () => {
    restoreBoardSettings = await setMembershipYearBoundary();
    await wipe();
});

afterAll(async () => {
    await wipe();
    await restoreBoardSettings();
    await prisma.$disconnect();
});

it('creates one next run when two are started at once', async () => {
    const board = await person('board');
    const leader = await person('leader');
    const previous = await prisma.program.create({
        data: {
            ...fixtureProgramName(`${TAG} first`), leadMentorId: leader.id, phase: 'FINISHED', appliesToYear: 2098,
            startAt: new Date('2099-01-01'), endAt: new Date('2099-03-31'),
        },
    });
    const start = (name: string) => startNextRun(
        previous.id,
        { name: `${TAG} ${name}`, startAt: '2099-04-01', endAt: '2099-06-30', free: true },
        { id: board.id, isBoardMember: true },
    );

    const results = await Promise.allSettled([start('second A'), start('second B')]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 409, message: 'This run already has a next run.' } });
    expect(await prisma.program.count({ where: { previousRunId: previous.id } })).toBe(1);
});
