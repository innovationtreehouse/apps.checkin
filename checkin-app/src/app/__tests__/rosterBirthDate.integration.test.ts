/**
 * @jest-environment node
 */
/** A program's lead mentor and core volunteers never receive a participant's date of birth, on the program's roster or a session's. */
import { GET as EVENT_GET } from '@/app/api/events/[id]/route';
import { GET as PROGRAM_GET } from '@/app/api/programs/[id]/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { fixtureProgramName } from '@/test-helpers/programName';
import { householdWithLead } from '@/test-helpers/householdLead';
import { getServerSession } from 'next-auth/next';
import type { NextRequest } from 'next/server';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));

const TAG = 'roster-birth-date-test';
const BORN = '2014-03-02';
const staff = { 'lead mentor': 0, 'core volunteer': 0 };
const rosterIds = { program: 0, session: 0 };

async function wipe() {
    await prisma.event.deleteMany({ where: { name: { contains: TAG } } });
    await prisma.programVolunteer.deleteMany({ where: { program: { name: { contains: TAG } } } });
    await fixtureClient.programParticipant.deleteMany({ where: { program: { name: { contains: TAG } } } });
    await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
    await prisma.person.deleteMany({ where: { household: { name: { contains: TAG } } } });
    await prisma.household.deleteMany({ where: { name: { contains: TAG } } });
}

beforeAll(async () => {
    await wipe();
    const householdId = await householdWithLead(fixtureClient, { name: `HH ${TAG}` });
    const person = (name: string, dateOfBirth?: Date) => fixtureClient.person.create({ data: { name: `${name} ${TAG}`, householdId, dateOfBirth } });
    staff['lead mentor'] = (await person('Lead')).id;
    staff['core volunteer'] = (await person('Core')).id;
    const kid = await person('Kid', new Date(BORN));
    const program = await prisma.program.create({
        data: {
            appliesToYear: 2026, ...fixtureProgramName(`Prog ${TAG}`), startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'),
            leadMentorId: staff['lead mentor'], volunteers: { create: { personId: staff['core volunteer'], isCore: true } },
        },
    });
    await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: kid.id, status: 'ACTIVE' } });
    const session = await prisma.event.create({
        data: { programId: program.id, name: `Session ${TAG}`, startAt: new Date('2026-08-01T15:00:00Z'), endAt: new Date('2026-08-01T17:00:00Z') },
    });
    Object.assign(rosterIds, { program: program.id, session: session.id });
});

afterAll(wipe);

const ROSTERS = { program: ['programs', PROGRAM_GET], session: ['events', EVENT_GET] } as const;

it.each([
    ['lead mentor', 'program'],
    ['core volunteer', 'program'],
    ['lead mentor', 'session'],
    ['core volunteer', 'session'],
] as const)("a %s reads the %s's roster without a date of birth", async (viewer, roster) => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: staff[viewer] } });
    const [path, read] = ROSTERS[roster];
    const id = String(rosterIds[roster]);

    const res = await read(new Request(`http://localhost:4000/api/${path}/${id}`) as unknown as NextRequest, { params: Promise.resolve({ id }) });

    expect(res.status).toBe(200);
    const answer = JSON.stringify(await res.json());
    expect(answer).toContain(`Kid ${TAG}`);
    expect(answer).not.toContain('dateOfBirth');
    expect(answer).not.toContain(BORN);
});
