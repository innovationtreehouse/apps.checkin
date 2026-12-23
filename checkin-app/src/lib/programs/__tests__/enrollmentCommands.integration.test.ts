/**
 * @jest-environment node
 *
 * The enroll and re-enroll commands on Postgres, and the enrollment rules that
 * reach them: the row each one writes, the stint fields a re-enrolment clears,
 * and the audit row beside each move.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { withTx } from '@/lib/db-client';
import { enrollPlace, reenrollPlace } from '@/lib/programs/enrollmentCommands';
import { enrollParticipant } from '@/lib/programs/participantEnrollment';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('@/lib/notifications', () => ({ sendNotification: jest.fn(async () => true) }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ openPersonAgreementOnEngage: jest.fn(async () => undefined) }));

const TAG = 'enrollment-commands-test';

describe('enroll and re-enroll commands', () => {
    let personId: number;
    let actorId: number;
    let freeId: number;
    let pricedId: number;
    const householdIds: number[] = [];

    const auditRows = (programId: number) => prisma.auditLog.findMany({
        where: { tableName: 'ProgramParticipant', affectedEntityId: personId, secondaryAffectedEntity: programId },
        orderBy: { id: 'asc' },
    });

    beforeAll(async () => {
        const person = await fixtureClient.person.create({
            data: { name: 'Command Kid', email: `${TAG}-kid@example.com`, isHouseholdLead: true, household: { create: { name: TAG } } },
        });
        const actor = await fixtureClient.person.create({
            data: { name: 'Command Board', email: `${TAG}-board@example.com`, isBoardMember: true, isHouseholdLead: true, household: { create: { name: `${TAG} board` } } },
        });
        personId = person.id;
        actorId = actor.id;
        householdIds.push(person.householdId, actor.householdId);
        const mkProgram = async (name: string, priceCents: number | null) => (await prisma.program.create({
            data: {
                leadMentorId: actorId, appliesToYear: 2099, startAt: new Date('2099-01-01'), endAt: new Date('2099-12-31'), enrollmentStatus: 'OPEN',
                ...fixtureProgramName(`${TAG} ${name}`), orgMemberPriceCents: priceCents, nonOrgMemberPriceCents: priceCents,
            },
        })).id;
        freeId = await mkProgram('free', null);
        pricedId = await mkProgram('priced', 5000);
    });

    afterEach(async () => {
        await fixtureClient.programParticipant.deleteMany({ where: { personId } });
        await prisma.auditLog.deleteMany({ where: { tableName: 'ProgramParticipant', affectedEntityId: personId } });
    });

    afterAll(async () => {
        await prisma.program.deleteMany({ where: { id: { in: [freeId, pricedId] } } });
        await prisma.person.deleteMany({ where: { id: { in: [personId, actorId] } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    });

    it('creates a free place ACTIVE and a priced one PENDING, each with a CREATE audit row', async () => {
        const free = await withTx(prisma, (tx) => enrollPlace(tx, { programId: freeId, personId }, true, actorId));
        const priced = await withTx(prisma, (tx) => enrollPlace(tx, { programId: pricedId, personId }, false, actorId));
        expect([free.status, priced.status]).toEqual(['ACTIVE', 'PENDING']);
        const [audit] = await auditRows(pricedId);
        expect(audit).toMatchObject({ action: 'CREATE', actorId, newData: expect.objectContaining({ status: 'PENDING', programId: pricedId, personId }) });
    });

    it('reactivates a withdrawn place, clearing the last stint, with an EDIT audit row', async () => {
        await fixtureClient.programParticipant.create({
            data: {
                programId: pricedId, personId, status: 'WITHDRAWN', endedAt: new Date('2099-02-01'),
                shopifyOrderId: '1234', wasOrgMemberAtApproval: true, seatTakenWithoutSaleAt: new Date('2099-01-15'), enrollmentBasis: 'COMP',
            },
        });
        const row = await withTx(prisma, (tx) => reenrollPlace(tx, { programId: pricedId, personId }, false, actorId));
        expect(row).toMatchObject({
            status: 'PENDING', endedAt: null, shopifyOrderId: null, wasOrgMemberAtApproval: null,
            seatTakenWithoutSaleAt: null, enrollmentBasis: null, scholarshipRequestKind: null, pendingSince: expect.any(Date),
        });
        const [audit] = await auditRows(pricedId);
        expect(audit).toMatchObject({ action: 'EDIT', actorId, newData: expect.objectContaining({ status: 'PENDING' }) });
    });

    it('reactivates a withdrawn place on a free program as ACTIVE', async () => {
        await fixtureClient.programParticipant.create({ data: { programId: freeId, personId, status: 'WITHDRAWN', endedAt: new Date('2099-02-01') } });
        const row = await withTx(prisma, (tx) => reenrollPlace(tx, { programId: freeId, personId }, true, actorId));
        expect(row?.status).toBe('ACTIVE');
    });

    it('leaves a place that is not withdrawn untouched and writes no audit row', async () => {
        await fixtureClient.programParticipant.create({ data: { programId: pricedId, personId, status: 'ACTIVE' } });
        expect(await withTx(prisma, (tx) => reenrollPlace(tx, { programId: pricedId, personId }, false, actorId))).toBeNull();
        expect(await auditRows(pricedId)).toEqual([]);
    });

    it('enrolls through the rules: a Board member creates a free place, then re-enrolls it once withdrawn', async () => {
        const actor = { id: actorId, isSysadmin: false, isBoardMember: true, isFinance: false };
        const request = { basis: null, orderId: '', note: '', override: false };
        const first = await enrollParticipant(freeId, personId, request, actor);
        expect(first).toEqual({ enrollment: expect.objectContaining({ status: 'ACTIVE' }) });

        await fixtureClient.programParticipant.update({
            where: { programId_personId: { programId: freeId, personId } },
            data: { status: 'WITHDRAWN', endedAt: new Date() },
        });
        const again = await enrollParticipant(freeId, personId, request, actor);
        expect(again).toEqual({ enrollment: expect.objectContaining({ status: 'ACTIVE', endedAt: null }) });
        expect((await auditRows(freeId)).map((r) => r.action)).toEqual(['CREATE', 'EDIT']);
    });
});
