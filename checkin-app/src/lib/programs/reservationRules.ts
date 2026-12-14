/**
 * The rules a run's reservation settings obey: the reminder schedule, the shared
 * confirmation deadline, and when a place may be reserved. Pure and client-safe.
 * Dates are calendar days at UTC midnight, the `@db.Date` shape.
 */

export const REMINDERS_FIRST = "Set the confirmation reminders first.";
export const RESERVATIONS_OFF = "Reservations are not switched on for this run.";
export const NO_FUTURE_DEADLINE = "This run has no confirmation deadline in the future. Ask the Board to set one.";

/** The error code a deadline edit answers while its warnings wait for the editor to confirm. */
export const DEADLINE_ACKNOWLEDGEMENT_CODE = "DEADLINE_ACKNOWLEDGEMENT_REQUIRED";

export const MAX_REMINDER_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

export type ReminderDaysResult = { ok: true; days: number[] } | { ok: false; message: string };

/** A saved schedule: at least one whole number of days before the deadline, each once, largest first. */
export function parseReminderDays(value: unknown): ReminderDaysResult {
    if (!Array.isArray(value) || value.length === 0) {
        return { ok: false, message: "Choose at least one day before the deadline to remind families." };
    }
    if (!value.every((d): d is number => Number.isInteger(d) && d >= 1 && d <= MAX_REMINDER_DAYS)) {
        return { ok: false, message: `Each reminder is a whole number of days from 1 to ${MAX_REMINDER_DAYS} before the deadline.` };
    }
    return { ok: true, days: [...new Set(value)].sort((a, b) => b - a) };
}

/** The calendar day a reminder sent `daysBefore` the deadline falls on. */
export function reminderDay(deadline: Date, daysBefore: number): Date {
    return new Date(deadline.getTime() - daysBefore * DAY_MS);
}

/** The days of a schedule whose reminder day fell before `today` under `deadline`. */
export function passedReminderDays(deadline: Date | null, reminderDays: readonly number[], today: Date): number[] {
    if (!deadline) return [];
    return reminderDays.filter((d) => reminderDay(deadline, d).getTime() < today.getTime());
}

/** Whether a reservation made `today` comes after the run's first reminder day. */
export function insideReminderWindow(deadline: Date, reminderDays: readonly number[], today: Date): boolean {
    if (reminderDays.length === 0) return false;
    return today.getTime() > reminderDay(deadline, Math.max(...reminderDays)).getTime();
}

/** The warnings a deadline edit shows before it saves; empty when there is nothing to confirm. */
export function deadlineMoveWarnings(input: {
    newDeadline: Date;
    today: Date;
    reservedCount: number;
    reminderDays: readonly number[];
    remindersSent: readonly number[];
}): string[] {
    const { newDeadline, today, reservedCount, reminderDays, remindersSent } = input;
    const warnings: string[] = [];
    if (newDeadline.getTime() <= today.getTime() && reservedCount > 0) {
        warnings.push(`${reservedCount} unconfirmed place${reservedCount === 1 ? "" : "s"} will be released tonight.`);
    }
    for (const days of [...reminderDays].sort((a, b) => b - a)) {
        if (remindersSent.includes(days)) continue;
        if (reminderDay(newDeadline, days).getTime() < today.getTime()) {
            warnings.push(`The ${days}-day${days === 1 ? "" : "s"}-before reminder will not be sent.`);
        }
    }
    return warnings;
}

/** The run fields that decide whether a place may be reserved on it. */
export type ReservationSettings = {
    reservationsEnabled: boolean;
    confirmationDeadline: Date | null;
    confirmationRemindersSetAt: Date | null;
};

/** Why nobody may reserve on this run today, or null when they may. */
export function reservationRefusal(run: ReservationSettings, today: Date): string | null {
    if (!run.reservationsEnabled) return RESERVATIONS_OFF;
    if (!run.confirmationDeadline || run.confirmationDeadline.getTime() <= today.getTime()) return NO_FUTURE_DEADLINE;
    if (!run.confirmationRemindersSetAt) return REMINDERS_FIRST;
    return null;
}
