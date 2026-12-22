import { sendNotification, sendHandEnrollmentConfirmation, notifyNewProgramAnnounced, sendCheckinNotifications } from '../notifications';
import { sendEmail } from '../email';
import { logIntegrationError } from '../logger';
import { isActiveOrgMemberThrough } from '../orgMembership';
import prisma from '../prisma';

jest.mock('../email', () => ({
    sendEmail: jest.fn(),
    runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())),
}));
jest.mock('../orgMembership', () => ({
    ACTIVE_ORG_MEMBER_PERSON_WHERE: {},
    programCoverageDate: () => new Date('2026-12-01'),
    isActiveOrgMemberThrough: jest.fn(),
}));
jest.mock('../appSettings', () => ({ ...jest.requireActual('../appSettings'), orgToday: async () => new Date('2026-12-20T00:00:00Z') }));
jest.mock('../logger', () => ({ ...jest.requireActual('../logger'), logIntegrationError: jest.fn() }));
jest.mock('../prisma', () => ({
    __esModule: true,
    default: { person: { findUnique: jest.fn(), findMany: jest.fn() } },
}));

const mockSendEmail = sendEmail as jest.Mock;
const mockIsActiveOrgMemberThrough = isActiveOrgMemberThrough as jest.Mock;
const mockFindUnique = (prisma as unknown as { person: { findUnique: jest.Mock } }).person.findUnique;
const mockFindMany = (prisma as unknown as { person: { findMany: jest.Mock } }).person.findMany;

const ADULT = { dateOfBirth: new Date('1980-01-01T00:00:00Z'), isDeclaredAdult: false, householdId: 4 };
const YOUTH = { email: 'kid@b.com', name: 'Sam', dateOfBirth: new Date('2015-01-01T00:00:00Z'), isDeclaredAdult: false, householdId: 4 };

describe('sendNotification return contract', () => {
    beforeEach(() => jest.clearAllMocks());

    it('sends despite a stored all-email switch, which no longer exists', async () => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', ...ADULT, notificationSettings: { email: false } });
        mockSendEmail.mockResolvedValue(true);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);
        expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it('returns sendEmail boolean when enabled', async () => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', ...ADULT, notificationSettings: {} });
        mockSendEmail.mockResolvedValue(true);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);

        mockSendEmail.mockResolvedValue(false);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(false);
    });

    it('returns false when sendEmail throws (retryable)', async () => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', ...ADULT, notificationSettings: {} });
        mockSendEmail.mockRejectedValue(new Error('boom'));
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(false);
    });

    it('returns true when user not found (nothing to ever send)', async () => {
        mockFindUnique.mockResolvedValue(null);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});

describe('enrollment confirmations for a youth', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockSendEmail.mockResolvedValue(true);
    });

    const leads = [
        { email: 'lead1@b.com', name: 'Lead One', notificationSettings: {} },
        { email: 'lead2@b.com', name: 'Lead Two', notificationSettings: null },
    ];

    it('sends the enrollment confirmation to each lead, never the youth', async () => {
        mockFindUnique.mockResolvedValue({ ...YOUTH, notificationSettings: {} });
        mockFindMany.mockResolvedValue(leads);
        await expect(sendNotification(20, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);
        expect(mockSendEmail.mock.calls.map((c) => c[0]).sort()).toEqual(['lead1@b.com', 'lead2@b.com']);
        expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ householdId: 4, id: { not: 20 } }) }));
        expect(JSON.stringify(mockSendEmail.mock.calls[0])).toContain('Sam');
    });

    it('treats a person of unknown age as a youth', async () => {
        mockFindUnique.mockResolvedValue({ ...YOUTH, dateOfBirth: null, notificationSettings: {} });
        mockFindMany.mockResolvedValue([leads[0]]);
        await sendNotification(20, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' });
        expect(mockSendEmail.mock.calls.map((c) => c[0])).toEqual(['lead1@b.com']);
    });

    it('sends nothing for a youth with no household', async () => {
        mockFindUnique.mockResolvedValue({ ...YOUTH, householdId: null, notificationSettings: {} });
        await expect(sendNotification(20, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('sends the hand-enrollment confirmation only to leads who keep the kind on', async () => {
        mockFindUnique.mockResolvedValue({ ...YOUTH, notificationSettings: { emailHandEnrollments: true } });
        mockFindMany.mockResolvedValue([leads[0], { ...leads[1], notificationSettings: { emailHandEnrollments: false } }]);
        await sendHandEnrollmentConfirmation(20, 'Robotics', 'COMP');
        expect(mockSendEmail.mock.calls.map((c) => c[0])).toEqual(['lead1@b.com']);
        expect(JSON.stringify(mockSendEmail.mock.calls[0])).toContain('a free place');
    });

    it('sends nothing when the only lead turned the kind off', async () => {
        mockFindUnique.mockResolvedValue({ ...YOUTH, notificationSettings: {} });
        mockFindMany.mockResolvedValue([{ ...leads[0], notificationSettings: { emailHandEnrollments: false } }]);
        await sendHandEnrollmentConfirmation(20, 'Robotics', 'COMP');
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});

describe('sendHandEnrollmentConfirmation for an adult', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockSendEmail.mockResolvedValue(true);
    });

    it.each([[{}], [null], [{ emailHandEnrollments: true }]])('sends one confirmation naming the basis to the adult when settings are %p', async (notificationSettings) => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', ...ADULT, notificationSettings });
        await sendHandEnrollmentConfirmation(1, 'Robotics', 'OUTSIDE_PAYMENT');
        expect(mockSendEmail).toHaveBeenCalledTimes(1);
        expect(mockSendEmail.mock.calls[0][0]).toBe('a@b.com');
        expect(JSON.stringify(mockSendEmail.mock.calls[0])).toContain('paid outside the store');
        expect(mockFindMany).not.toHaveBeenCalled();
    });

    it('sends nothing when the adult turned the kind off', async () => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', ...ADULT, notificationSettings: { emailHandEnrollments: false } });
        await sendHandEnrollmentConfirmation(1, 'Robotics', 'COMP');
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('sends nothing to an adult with no address', async () => {
        mockFindUnique.mockResolvedValue({ email: null, name: 'A', ...ADULT, notificationSettings: {} });
        await sendHandEnrollmentConfirmation(1, 'Robotics', 'COMP');
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});

describe('a send that fails never fails the enrollment or announcement behind it', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('a hand-enrollment confirmation whose lookup fails', async () => {
        mockFindUnique.mockRejectedValueOnce(new Error('connection reset'));
        await expect(sendHandEnrollmentConfirmation(1, 'Robotics', 'COMP')).resolves.toBeUndefined();
        expect(mockFindUnique).toHaveBeenCalledTimes(1);
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('a new-program announcement whose recipient list cannot be read', async () => {
        mockFindMany.mockRejectedValueOnce(new Error('connection reset'));
        await expect(notifyNewProgramAnnounced({ name: 'Robotics', endAt: new Date('2026-12-01'), appliesToYear: 2026 })).resolves.toBeUndefined();
        expect(mockFindMany).toHaveBeenCalledTimes(1);
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});

describe('notifyNewProgramAnnounced opt-in filtering', () => {
    // clearAllMocks() wipes call data but NOT implementations, so the
    // mockRejectedValue('boom') set in the sendNotification describe above would
    // leak in and make these sends reject — recording the calls these tests
    // assert on while incidentally logging "Failed to send new-program
    // notifications:". Reset sendEmail to succeed: these tests exercise the
    // recipient-filtering logic, not the send failure path.
    beforeEach(() => {
        jest.clearAllMocks();
        mockSendEmail.mockResolvedValue(true);
    });

    const program = { name: 'Robotics', endAt: new Date('2026-12-01'), appliesToYear: 2026 };

    it('emails only prefs-passing users, defaulting ON, when coverage passes for all', async () => {
        mockFindMany.mockResolvedValue([
            { id: 1, email: 'in@b.com', name: 'In', notificationSettings: { notifyNewPrograms: true } },
            { id: 2, email: 'def@b.com', name: 'Def', notificationSettings: {} },            // default ON
            { id: 3, email: 'null@b.com', name: 'Null', notificationSettings: null },        // default ON
            { id: 4, email: 'out@b.com', name: 'Out', notificationSettings: { notifyNewPrograms: false } },
            { id: 5, email: 'master@b.com', name: 'Master', notificationSettings: { email: false } }, // no all-email switch
            { id: 6, email: '', name: 'Empty', notificationSettings: {} },                   // empty address
        ]);
        mockIsActiveOrgMemberThrough.mockResolvedValue(true);

        await notifyNewProgramAnnounced(program);

        expect(mockSendEmail).toHaveBeenCalledTimes(4);
        const recipients = mockSendEmail.mock.calls.map(c => c[0]);
        expect(recipients).toEqual(['in@b.com', 'def@b.com', 'null@b.com', 'master@b.com']);
    });

    it('excludes a prefs-passing person whose coverage does not extend through the program', async () => {
        mockFindMany.mockResolvedValue([
            { id: 1, email: 'covered@b.com', name: 'Covered', notificationSettings: {} },
            { id: 2, email: 'uncovered@b.com', name: 'Uncovered', notificationSettings: {} },
        ]);
        mockIsActiveOrgMemberThrough.mockImplementation((id: number) => Promise.resolve(id !== 2));

        await notifyNewProgramAnnounced(program);

        expect(mockSendEmail).toHaveBeenCalledTimes(1);
        const recipients = mockSendEmail.mock.calls.map(c => c[0]);
        expect(recipients).toEqual(['covered@b.com']);
        expect(mockIsActiveOrgMemberThrough).toHaveBeenCalledWith(2, new Date('2026-12-01'));
    });
});

describe('sendCheckinNotifications', () => {
    beforeEach(() => jest.clearAllMocks());

    it('logs a lookup that fails before the send as a failed email on Link Status, and does not retry', async () => {
        mockFindUnique.mockRejectedValue(new Error('connection reset'));
        jest.spyOn(console, 'error').mockImplementation(() => {});

        await sendCheckinNotifications(7, 'checkin');

        expect(logIntegrationError).toHaveBeenCalledTimes(1);
        expect(logIntegrationError).toHaveBeenCalledWith('email', 'Check-in email for person 7 not sent: connection reset', { personId: 7, type: 'checkin' });
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});
