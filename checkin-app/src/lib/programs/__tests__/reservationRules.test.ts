import {
    deadlineMoveWarnings,
    insideReminderWindow,
    NO_FUTURE_DEADLINE,
    parseReminderDays,
    passedReminderDays,
    REMINDERS_FIRST,
    reminderDay,
    reservationRefusal,
    RESERVATIONS_OFF,
} from '../reservationRules';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe('parseReminderDays', () => {
    it('keeps each day once, largest first', () => {
        expect(parseReminderDays([3, 14, 3])).toEqual({ ok: true, days: [14, 3] });
    });

    it.each([[[]], [null], [[0]], [[1.5]], [[400]], [['14']]])('refuses %p', (value) => {
        expect(parseReminderDays(value).ok).toBe(false);
    });
});

describe('reminderDay and insideReminderWindow', () => {
    it('counts back whole days from the deadline', () => {
        expect(reminderDay(day('2027-09-15'), 14)).toEqual(day('2027-09-01'));
    });

    it('is inside the window only after the first reminder day', () => {
        const deadline = day('2027-09-15');
        expect(insideReminderWindow(deadline, [14, 3], day('2027-09-01'))).toBe(false);
        expect(insideReminderWindow(deadline, [14, 3], day('2027-09-02'))).toBe(true);
        expect(insideReminderWindow(deadline, [], day('2027-09-14'))).toBe(false);
    });

    it('names the reminder days before today as passed, and none without a deadline', () => {
        expect(passedReminderDays(day('2027-09-15'), [14, 3], day('2027-09-12'))).toEqual([14]);
        expect(passedReminderDays(day('2027-09-15'), [14, 3], day('2027-09-13'))).toEqual([14, 3]);
        expect(passedReminderDays(null, [14, 3], day('2027-09-13'))).toEqual([]);
    });
});

describe('deadlineMoveWarnings', () => {
    const base = { today: day('2027-09-10'), reservedCount: 2, reminderDays: [14, 3], remindersSent: [] };

    it('warns that places go tonight when the deadline is today or past', () => {
        expect(deadlineMoveWarnings({ ...base, newDeadline: day('2027-09-10') })).toContain('2 unconfirmed places will be released tonight.');
    });

    it('names a reminder whose day has passed and was never sent', () => {
        expect(deadlineMoveWarnings({ ...base, newDeadline: day('2027-09-20') })).toEqual(['The 14-days-before reminder will not be sent.']);
    });

    it('stays quiet about a reminder already sent', () => {
        expect(deadlineMoveWarnings({ ...base, remindersSent: [14], newDeadline: day('2027-09-20') })).toEqual([]);
    });

    it('stays quiet about release when nothing is reserved', () => {
        expect(deadlineMoveWarnings({ ...base, reservedCount: 0, reminderDays: [], newDeadline: day('2027-09-01') })).toEqual([]);
    });
});

describe('reservationRefusal', () => {
    const today = day('2027-09-10');
    const open = { reservationsEnabled: true, confirmationDeadline: day('2027-10-01'), confirmationRemindersSetAt: new Date() };

    it('admits a run with the switch on, a future deadline and a saved schedule', () => {
        expect(reservationRefusal(open, today)).toBeNull();
    });

    it('refuses with the switch off, no future deadline, or no saved schedule', () => {
        expect(reservationRefusal({ ...open, reservationsEnabled: false }, today)).toBe(RESERVATIONS_OFF);
        expect(reservationRefusal({ ...open, confirmationDeadline: today }, today)).toBe(NO_FUTURE_DEADLINE);
        expect(reservationRefusal({ ...open, confirmationDeadline: null }, today)).toBe(NO_FUTURE_DEADLINE);
        expect(reservationRefusal({ ...open, confirmationRemindersSetAt: null }, today)).toBe(REMINDERS_FIRST);
    });
});
