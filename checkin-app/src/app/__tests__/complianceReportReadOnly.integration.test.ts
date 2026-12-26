/**
 * @jest-environment node
 */
/** Opening the compliance report on people whose background check has lapsed removes nobody, changes nothing and sends nothing. */
import { GET } from '@/app/api/membership-audit/compliance/route';
import prisma from '@/lib/prisma';
import { sendEmail } from '@/lib/email';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { setBgRecheckPolicy } from '@/test-helpers/boardSettings';
import { deletePeopleWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/email', () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

const TAG = 'compliance-read-only-test';
const DAY = 86_400_000;
const LONG_AGO = new Date('2015-01-01T00:00:00Z');
const NAMES = ['holder', 'participant', 'volunteer'].map((label) => `${label} ${TAG}`);

describe('opening the compliance report', () => {
    let restoreSettings: () => Promise<void>;
    let ids: number[];

    async function wipe() {
        const households = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
        const program = { name: { contains: TAG } };
        await fixtureClient.programParticipant.deleteMany({ where: { program } });
        await prisma.programVolunteer.deleteMany({ where: { program } });
        await prisma.program.deleteMany({ where: program });
        await deletePeopleWithDependents(fixtureClient, { householdId: { in: households } });
        await prisma.household.deleteMany({ where: { id: { in: households } } });
    }

    /** Everything a removal, a change or a notice would touch. */
    const snapshot = async () => ({
        people: await prisma.person.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } }),
        roles: await prisma.personRole.findMany({ where: { personId: { in: ids } }, orderBy: [{ personId: 'asc' }, { role: 'asc' }] }),
        participants: await prisma.programParticipant.findMany({ where: { personId: { in: ids } } }),
        volunteers: await prisma.programVolunteer.findMany({ where: { personId: { in: ids } } }),
        ledPrograms: await prisma.program.findMany({ where: { leadMentorId: { in: ids } } }),
        processes: await prisma.orgMembershipProcess.count(),
        auditRows: await prisma.auditLog.count(),
        emails: await prisma.emailOutbox.count(),
    });

    beforeAll(async () => {
        await wipe();
        restoreSettings = await setBgRecheckPolicy();
        ids = [];
        for (const name of NAMES) {
            const { id: householdId } = await prisma.household.create({ data: { name } });
            ids.push((await fixtureClient.person.create({
                data: { name, email: `${name.replace(' ', '-')}@example.com`, householdId, isHouseholdLead: true, isDeclaredAdult: true, lastBackgroundCheck: LONG_AGO },
            })).id);
        }
        const [holderId, participantId, volunteerId] = ids;
        await fixtureClient.person.update({ where: { id: holderId }, data: { isKeyholder: true, isBoardMember: true, roles: { create: [{ role: 'KEYHOLDER' }, { role: 'BOARD' }] } } });

        const now = new Date();
        const program = await prisma.program.create({
            data: { ...fixtureProgramName(`Program ${TAG}`), leadMentorId: holderId, appliesToYear: now.getUTCFullYear(), startAt: new Date(now.getTime() - DAY), endAt: new Date(now.getTime() + DAY) },
        });
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: participantId } });
        await prisma.programVolunteer.create({ data: { programId: program.id, personId: volunteerId } });
    });

    afterAll(async () => {
        await wipe();
        await restoreSettings();
        await prisma.$disconnect();
    });

    it('lists the people out of compliance and leaves them, their roles and their programs as they were', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ids[0], isBoardMember: true } });
        const before = await snapshot();

        const res = await GET(new Request('http://localhost:4000/api/membership-audit/compliance') as never);
        expect(res.status).toBe(200);
        // Without these people on it, an unchanged database would prove nothing.
        const { peopleNeedingBgCheck } = (await res.json()) as { peopleNeedingBgCheck: { name: string }[] };
        expect(peopleNeedingBgCheck.map((p) => p.name)).toEqual(expect.arrayContaining(NAMES));

        expect(await snapshot()).toEqual(before);
        expect(sendEmail).not.toHaveBeenCalled();
    });
});
