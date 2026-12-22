/**
 * @jest-environment node
 */
/**
 * Integration tests for the member-year 18+ roster
 * (GET /api/membership-audit/turning-18). The response passes through the
 * security stripper, which drops any bag key or field the registry entry does
 * not classify — so these assert the SHAPE survives (dateOfBirth, the nested
 * household and program, and the board's year boundary), not just the rows.
 */

import { GET } from '@/app/api/membership-audit/turning-18/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { snapshotBoardSettings } from '@/test-helpers/boardSettings';
import { getServerSession } from 'next-auth/next';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

const TAG = 'turning-18-api-test';
// Boundary month/day is all that matters; the stored year is arbitrary.
const BOUNDARY = new Date('2000-09-01T00:00:00Z');

function get() {
    return GET(new Request('http://localhost:4000/api/membership-audit/turning-18', {
        method: 'GET',
    }) as unknown as import('next/server').NextRequest);
}

type Row = {
    id: number;
    name: string | null;
    dateOfBirth: string | null;
    ageToCome: 'ADULT' | 'CHILD' | null;
    household: { id: number; name: string | null } | null;
    programParticipants: { program: { id: number; name: string } }[];
    programVolunteers: { program: { id: number; name: string } }[];
    programsLed: { id: number; name: string }[];
    programsAdministered: { program: { id: number; name: string } }[];
    instancesLed: { program: { id: number; name: string } }[];
};

describe('GET /api/membership-audit/turning-18', () => {
    let boardId: number;
    let householdId: number;
    let programId: number;
    let adultId: number;
    let youthId: number;
    let leadId: number;
    let unknownDobId: number;
    let declaredAdultId: number;
    let restoreBoardSettings: () => Promise<void> = async () => {};

    const cleanup = async () => {
        const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
        const hhIds = hhs.map(h => h.id);
        const people = await prisma.person.findMany({ where: { householdId: { in: hhIds } }, select: { id: true } });
        await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: people.map(p => p.id) } } });
        await prisma.programAdministrator.deleteMany({ where: { program: { name: { contains: TAG } } } });
        await prisma.programInstance.deleteMany({ where: { program: { name: { contains: TAG } } } });
        await prisma.programVolunteer.deleteMany({ where: { program: { name: { contains: TAG } } } });
        await prisma.program.deleteMany({ where: { name: { contains: TAG } } });
        await prisma.person.deleteMany({ where: { householdId: { in: hhIds } } });
        await prisma.household.deleteMany({ where: { id: { in: hhIds } } });
    };

    beforeAll(async () => {
        await cleanup();

        restoreBoardSettings = await snapshotBoardSettings();
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            update: { orgMembershipYearBoundary: BOUNDARY },
            create: { id: 1, orgMembershipYearBoundary: BOUNDARY },
        });

        const household = await prisma.household.create({ data: { name: `${TAG} household` } });
        householdId = household.id;
        const leader = await fixtureClient.person.create({ data: { name: `${TAG} leader`, dateOfBirth: new Date('1980-01-01'), isHouseholdLead: true, household: { create: { name: `${TAG} leader household` } } } });
        const program = await prisma.program.create({ data: { leadMentorId: leader.id, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2999-12-31'), ...fixtureProgramName(`${TAG} program`), phase: 'RUNNING' } });
        programId = program.id;

        const board = await fixtureClient.person.create({
            data: { name: `${TAG} board`, email: `board-${TAG}@example.com`, householdId, isBoardMember: true },
        });
        boardId = board.id;

        // Comfortably an adult at both boundaries, and enrolled in a program.
        const adult = await fixtureClient.person.create({
            data: { name: `${TAG} adult`, householdId, dateOfBirth: new Date('2000-01-01T00:00:00Z') },
        });
        adultId = adult.id;
        await fixtureClient.programParticipant.create({ data: { programId, personId: adultId } });

        // A 10-year-old: below the cutoff at both boundaries, so never on the roster.
        const youth = await fixtureClient.person.create({
            data: { name: `${TAG} youth`, householdId, dateOfBirth: new Date('2016-01-01T00:00:00Z') },
        });
        youthId = youth.id;

        // An adult who IS a household lead — the signer, deliberately excluded.
        const lead = await fixtureClient.person.create({
            data: { name: `${TAG} lead`, householdId, dateOfBirth: new Date('1980-01-01T00:00:00Z') },
        });
        leadId = lead.id;
        await prisma.person.update({ where: { id: leadId }, data: { isHouseholdLead: true } });

        // No DOB, no 25+ declaration: age unknown, could be turning 18.
        const unknown = await fixtureClient.person.create({
            data: { name: `${TAG} unknown dob`, householdId, dateOfBirth: null, isDeclaredAdult: false },
        });
        unknownDobId = unknown.id;

        // No DOB because a lead declared them 25+ — nothing to chase, stays off the roster.
        const declared = await fixtureClient.person.create({
            data: { name: `${TAG} declared adult`, householdId, dateOfBirth: null, isDeclaredAdult: true },
        });
        declaredAdultId = declared.id;
    });

    afterAll(async () => {
        await cleanup();
        await restoreBoardSettings();
        await prisma.$disconnect();
    });

    beforeEach(() => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
    });

    it('returns the adult with dateOfBirth, household and program surviving the stripper', async () => {
        const res = await get();
        expect(res.status).toBe(200);
        const body = await res.json();

        expect(body.BoardSettings.orgMembershipYearBoundary).toBe(BOUNDARY.toISOString());

        const row = (body.Person as Row[]).find(p => p.id === adultId);
        expect(row).toBeDefined();
        // The page derives both as-of ages from this field; if the registry's
        // 'everyones:personal' grant ever narrows, it lands here as null/absent.
        expect(row!.dateOfBirth).toBe('2000-01-01T00:00:00.000Z');
        expect(row!.household?.id).toBe(householdId);
        expect(row!.programParticipants.map(pp => pp.program.id)).toEqual([programId]);
    });

    it('names the programs a person volunteers on or leads until the end date, and no withdrawn place', async () => {
        const makePerson = (name: string) => fixtureClient.person.create({
            data: { name: `${TAG} ${name}`, householdId, dateOfBirth: new Date('2000-01-01T00:00:00Z') },
        });
        const volunteer = await makePerson('volunteer');
        const leader = await makePerson('program leader');
        const withdrawn = await makePerson('withdrawn');
        const participant = await makePerson('participant');
        const makeProgram = (name: string, endAt: string, phase: 'RUNNING' | 'FINISHED') => prisma.program.create({
            data: { leadMentorId: leader.id, appliesToYear: 2026, startAt: new Date('2020-01-01'), endAt: new Date(endAt), ...fixtureProgramName(`${TAG} ${name}`), phase },
        });
        const led = await makeProgram('led', '2999-12-31', 'RUNNING');
        const finished = await makeProgram('finished', '2020-12-31', 'FINISHED');
        const pastEnd = await makeProgram('past end', '2020-12-31', 'RUNNING');
        await prisma.programVolunteer.createMany({
            data: [{ programId, personId: volunteer.id }, { programId: finished.id, personId: volunteer.id }, { programId: pastEnd.id, personId: volunteer.id }],
        });
        await fixtureClient.programParticipant.create({ data: { programId: pastEnd.id, personId: participant.id } });
        await fixtureClient.programParticipant.create({ data: { programId: finished.id, personId: volunteer.id } });
        await fixtureClient.programParticipant.create({ data: { programId, personId: withdrawn.id, status: 'WITHDRAWN' } });

        const rows = (await (await get()).json()).Person as Row[];
        const parts = (id: number) => {
            const row = rows.find(p => p.id === id)!;
            return {
                places: row.programParticipants.map(pp => pp.program.id),
                volunteers: row.programVolunteers.map(pv => pv.program.id),
                leads: row.programsLed.map(p => p.id),
            };
        };
        expect(parts(volunteer.id)).toEqual({ places: [], volunteers: [programId], leads: [] });
        expect(parts(leader.id)).toEqual({ places: [], volunteers: [], leads: [led.id] });
        expect(parts(participant.id)).toEqual({ places: [pastEnd.id], volunteers: [], leads: [] });
        expect(parts(withdrawn.id)).toEqual({ places: [], volunteers: [], leads: [] });
    });

    it('names the programs a person administers or leads a run of, until the program or run ends', async () => {
        const makePerson = (name: string) => fixtureClient.person.create({
            data: { name: `${TAG} ${name}`, householdId, dateOfBirth: new Date('2000-01-01T00:00:00Z') },
        });
        const administrator = await makePerson('administrator');
        const runLeader = await makePerson('run leader');
        const programLeader = await makePerson('running program leader');
        const makeProgram = (name: string, startAt: string, endAt: string, phase: 'RUNNING' | 'FINISHED') => prisma.program.create({
            data: { leadMentorId: programLeader.id, appliesToYear: 2026, startAt: new Date(startAt), endAt: new Date(endAt), ...fixtureProgramName(`${TAG} ${name}`), phase },
        });
        const running = await makeProgram('administered', '2026-01-01', '2999-12-31', 'RUNNING');
        const ended = await makeProgram('ended', '2020-01-01', '2020-12-31', 'FINISHED');
        const endedRunOnly = await makeProgram('ended run', '2020-01-01', '2999-12-31', 'RUNNING');
        await prisma.programAdministrator.createMany({
            data: [running, ended].map(p => ({ programId: p.id, personId: administrator.id })),
        });
        await prisma.programInstance.createMany({
            data: [
                { programId: running.id, name: 'Current run', leadMentorId: runLeader.id },
                { programId: ended.id, name: 'Old run', leadMentorId: runLeader.id },
                { programId: endedRunOnly.id, name: 'Ended run', leadMentorId: runLeader.id, endDate: new Date('2020-06-30') },
            ],
        });

        const rows = (await (await get()).json()).Person as Row[];
        const parts = (id: number) => {
            const row = rows.find(p => p.id === id)!;
            return {
                administers: row.programsAdministered.map(pa => pa.program.id),
                leadsRunsOf: row.instancesLed.map(run => run.program.id),
            };
        };
        expect(parts(administrator.id)).toEqual({ administers: [running.id], leadsRunsOf: [] });
        expect(parts(runLeader.id)).toEqual({ administers: [], leadsRunsOf: [running.id] });
    });

    it('excludes household leads and anyone under 18 at the next boundary', async () => {
        const res = await get();
        const ids = ((await res.json()).Person as Row[]).map(p => p.id);
        expect(ids).not.toContain(leadId);
        expect(ids).not.toContain(youthId);
    });

    it('includes the unknown-age people with a null DOB, and excludes the declared 25+', async () => {
        const res = await get();
        const rows = (await res.json()).Person as Row[];

        // NULL never satisfies the SQL age cutoff, so this arm is the only thing
        // keeping a birthdate-less 17-year-old visible to the board.
        const unknown = rows.find(p => p.id === unknownDobId);
        expect(unknown).toBeDefined();
        expect(unknown!.dateOfBirth).toBeNull();

        expect(rows.map(p => p.id)).not.toContain(declaredAdultId);
    });

    it('sends the recorded age group of people whose exact age is to come, whatever their check or programs', async () => {
        const owed = (name: string, ageToCome: 'ADULT' | 'CHILD', lastBackgroundCheck: Date | null = null) => fixtureClient.person.create({
            data: { name: `${TAG} ${name}`, householdId, dateOfBirth: null, ageToCome, lastBackgroundCheck },
        });
        const inProgram = await owed('recorded adult in a program', 'ADULT');
        const noProgram = await owed('recorded adult', 'ADULT');
        const checked = await owed('recorded adult with a current check', 'ADULT', new Date());
        const child = await owed('recorded child', 'CHILD');
        await prisma.programVolunteer.create({ data: { programId, personId: inProgram.id } });

        const rows = (await (await get()).json()).Person as Row[];
        const sent = (id: number) => {
            const row = rows.find(p => p.id === id)!;
            expect(row).not.toHaveProperty('isDeclaredAdult');
            expect(row).not.toHaveProperty('lastBackgroundCheck');
            return { dateOfBirth: row.dateOfBirth, ageToCome: row.ageToCome, volunteers: row.programVolunteers.map(pv => pv.program.id) };
        };
        expect(sent(inProgram.id)).toEqual({ dateOfBirth: null, ageToCome: 'ADULT', volunteers: [programId] });
        expect(sent(noProgram.id)).toEqual({ dateOfBirth: null, ageToCome: 'ADULT', volunteers: [] });
        expect(sent(checked.id)).toEqual({ dateOfBirth: null, ageToCome: 'ADULT', volunteers: [] });
        expect(sent(child.id)).toEqual({ dateOfBirth: null, ageToCome: 'CHILD', volunteers: [] });
    });

    it('forbids a non-board caller', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: adultId, isBoardMember: false } });
        expect((await get()).status).toBe(403);
    });
});
