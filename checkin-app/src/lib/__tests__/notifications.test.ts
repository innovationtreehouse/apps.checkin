import { sendNotification, notifyNewProgramAnnounced, notifyLeaderChange, notifyRoleChanges, notifyCoreVolunteerChange, sendCheckinNotifications } from '../notifications';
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
jest.mock('../logger', () => ({ ...jest.requireActual('../logger'), logIntegrationError: jest.fn() }));
jest.mock('../prisma', () => ({
    __esModule: true,
    default: { person: { findUnique: jest.fn(), findMany: jest.fn() } },
}));

const mockSendEmail = sendEmail as jest.Mock;
const mockIsActiveOrgMemberThrough = isActiveOrgMemberThrough as jest.Mock;
const mockFindUnique = (prisma as unknown as { person: { findUnique: jest.Mock } }).person.findUnique;
const mockFindMany = (prisma as unknown as { person: { findMany: jest.Mock } }).person.findMany;

describe('sendNotification return contract', () => {
    beforeEach(() => jest.clearAllMocks());

    it('sends despite a stored all-email switch, which no longer exists', async () => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', notificationSettings: { email: false } });
        mockSendEmail.mockResolvedValue(true);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);
        expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it('returns sendEmail boolean when enabled', async () => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', notificationSettings: {} });
        mockSendEmail.mockResolvedValue(true);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);

        mockSendEmail.mockResolvedValue(false);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(false);
    });

    it('returns false when sendEmail throws (retryable)', async () => {
        mockFindUnique.mockResolvedValue({ email: 'a@b.com', name: 'A', notificationSettings: {} });
        mockSendEmail.mockRejectedValue(new Error('boom'));
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(false);
    });

    it('returns true when user not found (nothing to ever send)', async () => {
        mockFindUnique.mockResolvedValue(null);
        await expect(sendNotification(1, 'PROGRAM_ENROLLMENT', { programName: 'Robotics' })).resolves.toBe(true);
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('PROGRAM_ASSIGNMENT sends the welcome email with a manage link, not the generic "System Action" copy', async () => {
        mockFindUnique.mockResolvedValue({ email: 'lead@b.com', name: 'Lead', notificationSettings: {} });
        mockSendEmail.mockResolvedValue(true);

        await sendNotification(7, 'PROGRAM_ASSIGNMENT', { programName: 'FLL Team A', programId: 42 });

        expect(mockSendEmail).toHaveBeenCalledTimes(1);
        const [to, subject, html] = mockSendEmail.mock.calls[0];
        expect(to).toBe('lead@b.com');
        expect(subject).toBe('Your Innovation Treehouse Program has been Created!');
        expect(html).not.toContain('System Action');
        expect(html).toContain('FLL Team A');
        expect(html).toContain('/program-ops/programs/42');
        expect(html).toContain('href=');
    });
});

describe('notifyLeaderChange', () => {
    const program = { id: 42, name: 'FLL Team A' };
    const people: Record<number, { email: string; name: string; notificationSettings: object }> = {
        7: { email: 'old@b.com', name: 'Old Lead', notificationSettings: {} },
        9: { email: 'new@b.com', name: 'New Lead', notificationSettings: {} },
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockSendEmail.mockResolvedValue(true);
        mockFindUnique.mockImplementation(({ where }: { where: { id: number } }) => Promise.resolve(people[where.id] ?? null));
    });

    const sentTo = (to: string) => mockSendEmail.mock.calls.find(([addr]) => addr === to);

    it('emails the new leader the program link and the previous leader that they no longer lead it', async () => {
        await notifyLeaderChange(program, 7, 9);

        expect(mockSendEmail).toHaveBeenCalledTimes(2);
        const [, newSubject, newHtml] = sentTo('new@b.com')!;
        expect(newSubject).toBe('You now lead FLL Team A');
        expect(newHtml).toContain('/program-ops/programs/42');
        expect(newHtml).not.toMatch(/Created|initialized|first couple of events/);
        const [, oldSubject, oldHtml] = sentTo('old@b.com')!;
        expect(oldSubject).toBe('You no longer lead FLL Team A');
        expect(oldHtml).toContain('Old Lead');
        expect(oldHtml).not.toContain('/program-ops/programs/42');
    });

    it('emails only the new leader when the program had none', async () => {
        await notifyLeaderChange(program, null, 9);
        expect(mockSendEmail.mock.calls.map(([to]) => to)).toEqual(['new@b.com']);
    });

    it('sends nothing when the leader stays the same', async () => {
        await notifyLeaderChange(program, 7, 7);
        expect(mockSendEmail).not.toHaveBeenCalled();
    });
});

describe('notifyRoleChanges and notifyCoreVolunteerChange', () => {
    const people: Record<number, { email: string; name: string }> = {
        7: { email: 'old@b.com', name: 'Old Holder' },
        9: { email: 'new@b.com', name: 'New Holder' },
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockSendEmail.mockResolvedValue(true);
        mockFindUnique.mockImplementation(({ where }: { where: { id: number } }) => Promise.resolve(people[where.id] ?? null));
    });

    const subjects = () => Object.fromEntries(mockSendEmail.mock.calls.map(([to, subject]) => [to, subject]));

    it('emails a person granted a role that they now hold it', async () => {
        await notifyRoleChanges([{ personId: 9, flag: 'isBackgroundCheckReviewer', on: true }]);
        expect(subjects()).toEqual({ 'new@b.com': 'You now hold Background-check reviewer' });
        expect(mockSendEmail.mock.calls[0][2]).toContain('New Holder');
    });

    it('emails a person whose role was revoked that they no longer hold it', async () => {
        await notifyRoleChanges([{ personId: 7, flag: 'isKeyVolunteer', on: false }]);
        expect(subjects()).toEqual({ 'old@b.com': 'You no longer hold Key Volunteer' });
    });

    it('emails both people when a role moves from one to the other', async () => {
        await notifyRoleChanges([
            { personId: 7, flag: 'isKeyholder', on: false },
            { personId: 9, flag: 'isKeyholder', on: true },
        ]);
        expect(subjects()).toEqual({ 'old@b.com': 'You no longer hold Keyholder', 'new@b.com': 'You now hold Keyholder' });
    });

    it('emails nobody when no role changed', async () => {
        await notifyRoleChanges([]);
        expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('emails a volunteer made core, with the program link', async () => {
        await notifyCoreVolunteerChange({ id: 42, name: 'FLL Team A' }, 9, true);
        const [to, subject, html] = mockSendEmail.mock.calls[0];
        expect([to, subject]).toEqual(['new@b.com', 'You are now a core volunteer for FLL Team A']);
        expect(html).toContain('/program-ops/programs/42');
    });

    it('emails a volunteer who stops being core', async () => {
        await notifyCoreVolunteerChange({ id: 42, name: 'FLL Team A' }, 7, false);
        expect(subjects()).toEqual({ 'old@b.com': 'You are no longer a core volunteer for FLL Team A' });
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
