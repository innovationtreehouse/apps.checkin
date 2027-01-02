/**
 * @jest-environment node
 *
 * Program administrators: who may be appointed, the own-household refusal, and removal.
 */
import prisma from '@/lib/prisma';
import { appointAdministrator, removeAdministrator } from '@/lib/programs/administrators';
import { isActiveOrgMember } from '@/lib/orgMembership';
import { ARCHIVED_HOUSEHOLD_REFUSAL, ArchivedHouseholdError, lockLiveHouseholdsOf } from '@/lib/household/archiveGuard';
import { openPersonAgreementOnEngage } from '@/lib/membership/personAgreementTriggers';
import { loadCheckReviews } from '@/lib/membership/checkStanding';
import { SELF_GRANT_REFUSAL_MESSAGE, SELF_GRANT_REFUSAL_TABLE } from '@/lib/membership/selfGrantGuard';

jest.mock('@/lib/appSettings', () => ({ orgToday: jest.fn(async () => new Date('2099-09-10T00:00:00Z')) }));
jest.mock('@/lib/household/archiveGuard', () => ({
    ...jest.requireActual('@/lib/household/archiveGuard'),
    lockLiveHouseholdsOf: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/orgMembership', () => ({ isActiveOrgMember: jest.fn() }));
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ openPersonAgreementOnEngage: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/membership/checkStanding', () => ({
    ...jest.requireActual('@/lib/membership/checkStanding'),
    checkValidFor: jest.fn().mockResolvedValue(new Date('2099-01-01T00:00:00Z')),
    loadCheckReviews: jest.fn().mockResolvedValue(new Map()),
}));

const tx = {
    programAdministrator: { create: jest.fn(), delete: jest.fn() },
    auditLog: { create: jest.fn() },
};

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        $transaction: (fn: (t: unknown) => unknown) => fn(tx),
        program: { findUnique: jest.fn() },
        person: { findUnique: jest.fn() },
        auditLog: { create: jest.fn() },
    },
}));

const db = prisma as unknown as {
    program: { findUnique: jest.Mock };
    person: { findUnique: jest.Mock };
    auditLog: { create: jest.Mock };
};

const PROGRAM = 5;
const ACTOR = 30;
const PERSON = 40;
const eligible = { householdId: 8, dateOfBirth: new Date('2060-01-01T00:00:00Z'), isDeclaredAdult: false, lastBackgroundCheck: new Date('2099-06-01T00:00:00Z') };

const people = (person: object, actor: object = { ...eligible, householdId: 4 }) =>
    db.person.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) => ({ [PERSON]: person, [ACTOR]: actor })[where.id] ?? null);

beforeEach(() => {
    jest.clearAllMocks();
    db.program.findUnique.mockResolvedValue({ appliesToYear: 2099, phase: 'RUNNING' });
    jest.mocked(isActiveOrgMember).mockResolvedValue(true);
    people(eligible);
    tx.programAdministrator.create.mockImplementation(async ({ data }: { data: object }) => data);
});

describe('appointing', () => {
    it('appoints a cleared member of at least 23, with an audit row', async () => {
        await appointAdministrator(PROGRAM, PERSON, ACTOR);
        expect(tx.programAdministrator.create).toHaveBeenCalledWith(expect.objectContaining({ data: { programId: PROGRAM, personId: PERSON } }));
        expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'CREATE', tableName: 'ProgramAdministrator', actorId: ACTOR, affectedEntityId: PERSON });
    });

    it.each([
        ['under 23', { dateOfBirth: new Date('2076-09-11T00:00:00Z') }, true, 'A program administrator must be at least 23 years old'],
        ['not a member', {}, false, 'A program administrator must be in an active Treehouse Membership'],
        ['without a passed background check', { lastBackgroundCheck: null }, true, 'A program administrator must have a current background-check clearance'],
    ])('refuses someone %s, saying so', async (_who, fields, isMember, message) => {
        people({ ...eligible, ...fields });
        jest.mocked(isActiveOrgMember).mockResolvedValue(isMember);
        await expect(appointAdministrator(PROGRAM, PERSON, ACTOR)).rejects.toMatchObject({ status: 400, message });
        expect(tx.programAdministrator.create).not.toHaveBeenCalled();
    });

    it.each(['BLOCKED', 'PENDING_BG_REVIEW'] as const)('judges the check date alone: a valid date is enough beside a review at %s', async (status) => {
        jest.mocked(loadCheckReviews).mockResolvedValue(new Map([[PERSON, [{ id: 1, status, bgConsentAt: true, sentBack: true }]]]));
        await appointAdministrator(PROGRAM, PERSON, ACTOR);
        expect(tx.programAdministrator.create).toHaveBeenCalled();

        people({ ...eligible, lastBackgroundCheck: null });
        await expect(appointAdministrator(PROGRAM, PERSON, ACTOR)).rejects.toMatchObject({ status: 400, message: 'A program administrator must have a current background-check clearance' });
    });

    it('refuses on a program that has ended', async () => {
        db.program.findUnique.mockResolvedValue({ appliesToYear: 2099, phase: 'FINISHED' });
        await expect(appointAdministrator(PROGRAM, PERSON, ACTOR)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('has ended') });
        expect(tx.programAdministrator.create).not.toHaveBeenCalled();
    });

    it('refuses someone in an archived household, saying so, and opens no agreement for them', async () => {
        jest.mocked(lockLiveHouseholdsOf).mockRejectedValueOnce(new ArchivedHouseholdError());
        await expect(appointAdministrator(PROGRAM, PERSON, ACTOR)).rejects.toMatchObject({ status: 409, message: ARCHIVED_HOUSEHOLD_REFUSAL });
        expect(tx.programAdministrator.create).not.toHaveBeenCalled();
        expect(openPersonAgreementOnEngage).not.toHaveBeenCalled();
    });

    it.each([
        ['yourself', ACTOR],
        ['someone in your household', PERSON],
    ])('refuses appointing %s and audits the attempt', async (_who, personId) => {
        people(eligible, eligible);
        await expect(appointAdministrator(PROGRAM, personId, ACTOR)).rejects.toMatchObject({ status: 403, message: SELF_GRANT_REFUSAL_MESSAGE });
        expect(tx.programAdministrator.create).not.toHaveBeenCalled();
        expect(db.auditLog.create).toHaveBeenCalledTimes(1);
        expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({
            tableName: SELF_GRANT_REFUSAL_TABLE, actorId: ACTOR, affectedEntityId: personId,
            newData: { reason: 'own_household', table: 'ProgramAdministrator', attempted: { programId: PROGRAM } },
        });
    });
});

describe('removing', () => {
    it('deletes the administrator and writes an audit row', async () => {
        await removeAdministrator(PROGRAM, PERSON, ACTOR);
        expect(tx.programAdministrator.delete).toHaveBeenCalledWith({ where: { programId_personId: { programId: PROGRAM, personId: PERSON } } });
        expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
            action: 'DELETE', tableName: 'ProgramAdministrator', actorId: ACTOR, affectedEntityId: PERSON, secondaryAffectedEntity: PROGRAM,
            oldData: { programId: PROGRAM, personId: PERSON },
        });
    });
});
