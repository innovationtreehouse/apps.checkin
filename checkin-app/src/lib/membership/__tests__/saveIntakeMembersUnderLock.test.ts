/**
 * @jest-environment node
 */
/** saveIntake goes by the household's members as they are once it holds the household lock. */
import { saveIntake, type IntakeSaveInput } from '@/lib/membership/intake';
import { intakeErrorResponse } from '@/lib/membership/intakeResponse';
import { addHouseholdLead } from '@/lib/household/leads';
import { lockLiveHouseholds } from '@/lib/household/archiveGuard';
import { upsertPrimaryContact } from '@/lib/emergencyContacts/service';
import { notifyBoardOfYouthLeads } from '@/lib/membership/boardAlerts';

const mockPerson = { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), create: jest.fn() };
const mockHousehold = { update: jest.fn() };
const mockTx = { person: mockPerson, household: mockHousehold, $queryRaw: jest.fn() };

jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        get person() { return mockPerson; },
        orgMembershipProcess: { findFirst: jest.fn().mockResolvedValue(null) },
        boardSettings: { findUnique: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(mockTx)),
    },
}));
jest.mock('@/lib/household/archiveGuard', () => ({
    ...jest.requireActual('@/lib/household/archiveGuard'),
    lockLiveHouseholds: jest.fn(),
}));
jest.mock('@/lib/household/leads', () => ({ ...jest.requireActual('@/lib/household/leads'), addHouseholdLead: jest.fn() }));
jest.mock('@/lib/emergencyContacts/service', () => ({
    ...jest.requireActual('@/lib/emergencyContacts/service'),
    upsertPrimaryContact: jest.fn(),
    reconcileAndWarn: jest.fn().mockResolvedValue(null),
}));
jest.mock('@/lib/membership/householdStatus', () => ({
    ensureHouseholdMembership: jest.fn(),
    lockAndFindDeniedHousehold: jest.fn(),
    raiseDeniedHouseholdActivity: jest.fn(),
}));
jest.mock('@/lib/membership/boardAlerts', () => ({
    ...jest.requireActual('@/lib/membership/boardAlerts'),
    notifyBoardOfYouthLeads: jest.fn().mockResolvedValue([]),
}));
jest.mock('@/lib/membership/checkStarted', () => ({ getOwnBackgroundCheck: jest.fn() }));

const CALLER = 1, SECOND_PARENT = 4, CHILD = 5;
const childDob = new Date(Date.UTC(new Date().getUTCFullYear() - 9, 0, 1));

type Member = { id: number; isHouseholdLead: boolean; dateOfBirth: Date | null; isDeclaredAdult: boolean; ageToCome: null; name?: string; allergies?: string | null };
const caller: Member = { id: CALLER, isHouseholdLead: true, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null };
const secondParent: Member = { id: SECOND_PARENT, isHouseholdLead: true, dateOfBirth: null, isDeclaredAdult: true, ageToCome: null };
const child: Member = { id: CHILD, isHouseholdLead: false, dateOfBirth: childDob, isDeclaredAdult: false, ageToCome: null };

/** The household's members as the save first loads them, then as they are under the lock. */
function members(before: Member[], underLock: Member[]) {
    mockPerson.findUnique.mockResolvedValue({
        ...before.find((m) => m.id === CALLER),
        householdId: 7,
        household: { householdMembers: before, orgMembership: null, emergencyContacts: [] },
    });
    mockPerson.findMany.mockResolvedValue(underLock);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockPerson.findFirst.mockResolvedValue({ id: CALLER });
});

describe('saveIntake when someone is not in the household once it is locked', () => {
    const rest: IntakeSaveInput = {
        household: { line1: '1 Main St', emergencyContactName: 'Aunt May' },
        primaryParent: { name: 'Caller' },
    };

    it.each<[string, Member[], Member[], IntakeSaveInput]>([
        ['a child who has just left', [caller, secondParent, child], [caller, secondParent], { children: [{ id: CHILD, name: 'Kid', dob: '2015-01-01' }] }],
        ['a second parent who has just left', [caller, secondParent, child], [caller, child], { secondaryParent: { id: SECOND_PARENT, name: 'Parent', over25: true } }],
        ['a child who left before the save began', [caller], [caller], { children: [{ id: CHILD, name: 'Kid', dob: '2015-01-01' }] }],
        ['a second parent who left before the save began', [caller], [caller], { secondaryParent: { id: SECOND_PARENT, name: 'Parent', over25: true } }],
    ])('refuses the whole save when the form names %s, updating and creating nobody', async (_who, before, underLock, named) => {
        members(before, underLock);

        const error: unknown = await saveIntake(CALLER, { ...rest, ...named }).catch((e: unknown) => e);

        expect(error).toMatchObject({
            code: 'household_changed',
            message: 'Someone on this form is no longer in your household. Reload and try again.',
        });
        expect(intakeErrorResponse(error, 'test').status).toBe(409);
        expect(mockHousehold.update).not.toHaveBeenCalled();
        expect(upsertPrimaryContact).not.toHaveBeenCalled();
        expect(mockPerson.update).not.toHaveBeenCalled();
        expect(mockPerson.create).not.toHaveBeenCalled();
        expect(addHouseholdLead).not.toHaveBeenCalled();
    });

    it('saves when the form does not name them', async () => {
        members([caller, secondParent, child], [caller, secondParent]);

        await saveIntake(CALLER, { secondaryParent: { id: SECOND_PARENT, name: 'Parent' } });

        expect(mockPerson.update).toHaveBeenCalledWith({ where: { id: SECOND_PARENT }, data: { name: 'Parent' } });
    });
});

describe('saveIntake with an age added before the household is locked', () => {
    it.each<[string, Member, IntakeSaveInput]>([
        ['children', child, { children: [{ id: CHILD, dob: '' }] }],
        ['secondaryParent', secondParent, { secondaryParent: { id: SECOND_PARENT, dob: '', over25: false } }],
    ])('refuses a blank age under %s, keeping the one on file', async (field, withAge, input) => {
        const others = [caller, secondParent, child].filter((m) => m !== withAge);
        members([...others, { ...withAge, dateOfBirth: null, isDeclaredAdult: false }], [...others, withAge]);

        await expect(saveIntake(CALLER, input)).rejects.toMatchObject({ code: 'age_required', fields: [field] });

        expect(mockPerson.update).not.toHaveBeenCalled();
    });

    it('refuses a blank age for the caller, keeping the one on file', async () => {
        members([{ ...caller, isDeclaredAdult: false }], [caller]);

        await expect(saveIntake(CALLER, { primaryParent: { dob: '', over25: false } }))
            .rejects.toMatchObject({ code: 'age_required', fields: ['primaryParent'] });

        expect(mockPerson.update).not.toHaveBeenCalled();
    });

    it('refuses declaring a second parent over 25 whose date on file is now under 18', async () => {
        const noAge = { ...secondParent, isDeclaredAdult: false };
        members([caller, noAge], [caller, { ...noAge, dateOfBirth: childDob }]);

        await expect(saveIntake(CALLER, { secondaryParent: { id: SECOND_PARENT, dob: '', over25: true } }))
            .rejects.toMatchObject({ code: 'under_18_declared' });

        expect(mockPerson.update).not.toHaveBeenCalled();
    });
});

describe('saveIntake when the caller is under 18 once the household is locked', () => {
    const noAge: Member = { ...caller, isDeclaredAdult: false };
    const youth: Member = { ...noAge, dateOfBirth: childDob, name: 'Caller', allergies: 'nuts' };
    const kid = { id: CHILD, name: 'Kid' };

    it.each<[string, IntakeSaveInput]>([
        ['the primary parent, over 25', { primaryParent: { dob: '', over25: true }, children: [kid] }],
        ['the second parent, over 25', { secondaryParent: { id: CALLER, dob: '', over25: true }, children: [kid] }],
        ['a child with another date', { children: [{ id: CALLER, dob: '1990-01-01' }, kid] }],
        ['a child with a blank date', { children: [{ id: CALLER, dob: '' }, kid] }],
    ])('leaves their record as it is when the form names them as %s, and saves the rest', async (_section, input) => {
        members([noAge, child], [youth, child]);

        const { rejections } = await saveIntake(CALLER, input);

        expect(rejections).toEqual([{
            section: 'primaryParent',
            code: 'youth',
            message: "We saved the rest of the form, but someone under 18 can't change their own details, so yours were left as they were.",
        }]);
        expect(mockPerson.update.mock.calls.map(([args]) => args)).toEqual([{ where: { id: CHILD }, data: { name: 'Kid' } }]);
        expect(addHouseholdLead).not.toHaveBeenCalled();
    });

    const onFile = { name: 'Caller', dob: childDob.toISOString().slice(0, 10), allergies: 'nuts' };
    const sections: [string, IntakeSaveInput][] = [
        ['the primary parent', { primaryParent: { ...onFile, over25: false } }],
        ['the second parent', { secondaryParent: { id: CALLER, ...onFile, over25: false } }],
        ['a child', { children: [{ id: CALLER, ...onFile }] }],
    ];

    describe.each(sections)('named as %s', (_section, input) => {
        it.each<[string, Member]>([
            ['unchanged since the save began', youth],
            ['changed since the save began', { ...youth, name: 'Old Name', allergies: null }],
        ])('reports nothing when the form sends the details on file, %s', async (_when, before) => {
            members([before], [youth]);

            const { rejections } = await saveIntake(CALLER, input);

            expect(rejections).toEqual([]);
            expect(mockPerson.update).not.toHaveBeenCalled();
        });
    });
});

it('gives the Board alert the dates of birth read under the lock', async () => {
    const underLock = [caller, { ...secondParent, dateOfBirth: childDob, isDeclaredAdult: false }, child];
    members([caller, secondParent, child], underLock);

    await saveIntake(CALLER, { children: [{ id: CHILD, name: 'Kid' }] });

    expect(notifyBoardOfYouthLeads).toHaveBeenCalledTimes(1);
    expect(notifyBoardOfYouthLeads).toHaveBeenCalledWith(mockTx, underLock);
});

it('saves the details of an adult caller whose record is unchanged', async () => {
    members([caller], [caller]);

    const { rejections } = await saveIntake(CALLER, { primaryParent: { name: 'Caller', allergies: 'bees' } });

    expect(rejections).toEqual([]);
    expect(mockPerson.update.mock.calls.map(([args]) => args)).toEqual([{ where: { id: CALLER }, data: { name: 'Caller', allergies: 'bees' } }]);
});

it('saves the second parent and children of an unchanged household, reading its members after the lock', async () => {
    const all = [caller, secondParent, child];
    members(all, all);

    const { rejections } = await saveIntake(CALLER, {
        secondaryParent: { id: SECOND_PARENT, name: 'Parent', dob: '', over25: true },
        children: [{ id: CHILD, name: 'Kid', allergies: 'bees' }],
    });

    expect(rejections).toEqual([]);
    expect(mockPerson.update.mock.calls.map(([args]) => args)).toEqual([
        { where: { id: SECOND_PARENT }, data: { name: 'Parent', dateOfBirth: null, isDeclaredAdult: true, ageToCome: null } },
        { where: { id: CHILD }, data: { name: 'Kid', allergies: 'bees' } },
    ]);
    expect(mockPerson.create).not.toHaveBeenCalled();
    expect(mockPerson.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: 7 } }));
    expect(mockPerson.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(jest.mocked(lockLiveHouseholds).mock.invocationCallOrder[0]);
    expect(notifyBoardOfYouthLeads).toHaveBeenCalledWith(mockTx, all);
});
