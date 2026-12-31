/** @jest-environment node */
import type { Program } from "@/generated/prisma/client";
import {
    capacityStockChange, decisionInputsDrifted, judgeFields, judgePhase, judgeProgramYear, judgeReservedPlaces, judgeSchedule, judgeStoreEdit,
    parseReservationPatch, programChanges, type ProgramPatch,
} from "@/lib/programs/rules/programEdit";

const day = (d: string) => new Date(`${d}T00:00:00Z`);
const today = day("2099-09-10");

const run = {
    id: 5, name: "Robotics", phase: "UPCOMING", enrollmentStatus: "CLOSED", leadMentorId: 7,
    startAt: day("2099-10-01"), endAt: day("2099-12-01"), offSaleAt: null, saleEndedAt: null,
    maxParticipants: 10, orgMemberOnly: false, publiclyVisible: false,
    orgMemberPriceCents: 1000, nonOrgMemberPriceCents: 2000, shopifyVariantId: "v-1",
    reservationsEnabled: false, confirmationReminderDays: [3], confirmationRemindersSetAt: null, confirmationRemindersSent: [],
} as unknown as Program;
const ended = { ...run, offSaleAt: day("2099-09-01"), saleEndedAt: day("2099-09-01") };

describe("judgeFields", () => {
    it("reads the name, cap and leader a patch asks for", () => {
        expect(judgeFields({ name: " Robots ", maxParticipants: 12, leadMentorId: "8" }, run, true)).toEqual({ ok: true, newName: "Robots", newCap: 12, leadMentorId: 8 });
        expect(judgeFields({ maxParticipants: null }, run, false)).toEqual({ ok: true, newName: undefined, newCap: null, leadMentorId: undefined });
    });

    it.each<[ProgramPatch, string]>([
        [{ name: " " }, "Program name is required"],
        [{ maxParticipants: 0 }, "maxParticipants must be a positive integer"],
        [{ leadMentorId: undefined }, "Program Leader is required"],
        [{ name: " ", maxParticipants: 0 }, "Program name is required"],
    ])("refuses %j", (patch, message) => {
        expect(judgeFields(patch, run, true)).toEqual({ ok: false, refusal: "invalid", message });
    });

    it("lets only the Board change the leader, and anyone resend the current one", () => {
        expect(judgeFields({ leadMentorId: 8 }, run, false)).toMatchObject({ ok: false, refusal: "forbidden" });
        expect(judgeFields({ leadMentorId: 7 }, run, false)).toMatchObject({ ok: true, leadMentorId: 7 });
    });
});

it("judgePhase keeps an ended program ended, and never republishes a running one", () => {
    const finished = { ...run, phase: "FINISHED" as const };
    expect(judgePhase(finished, { phase: "UPCOMING" })?.message).toBe("This program has ended, so it can't return to an earlier phase.");
    expect(judgePhase(finished, { enrollmentStatus: "OPEN" })?.message).toBe("This program has ended, so enrollment can't be opened.");
    expect(judgePhase({ ...run, phase: "RUNNING" }, { phase: "UPCOMING" })?.message).toBe("Cannot publish a program that is already running.");
    expect(judgePhase({ ...run, phase: "PLANNING" }, { phase: "UPCOMING" })).toBeNull();
});

describe("parseReservationPatch", () => {
    const now = new Date("2099-09-10T15:00:00Z");
    const current = { ...run, confirmationDeadline: day("2099-09-24"), confirmationReminderDays: [14, 3], confirmationRemindersSent: [14] };

    it("stamps a saved schedule with the time it is given, and keeps a day already sent", () => {
        expect(parseReservationPatch({ confirmationReminderDays: [7, 14] }, current, false, today, now)).toEqual({
            ok: true, deadlineMoved: false,
            data: { confirmationRemindersSetAt: now, confirmationReminderDays: [14, 7], confirmationRemindersSent: [14] },
        });
    });

    it("a moved deadline counts only the reminder days already past as sent", () => {
        expect(parseReservationPatch({ confirmationDeadline: "2099-09-12" }, current, true, today, now)).toEqual({
            ok: true, deadlineMoved: true, data: { confirmationDeadline: day("2099-09-12"), confirmationRemindersSent: [14, 3] },
        });
        expect(parseReservationPatch({ confirmationDeadline: "2099-09-12" }, current, false, today, now)).toMatchObject({ ok: false, refusal: "forbidden" });
    });

    it("lets only the Board mark a run ongoing, and anyone resend the stored value", () => {
        const notOngoing = { ...current, ongoing: false };
        expect(parseReservationPatch({ ongoing: true }, notOngoing, true, today, now)).toEqual({ ok: true, deadlineMoved: false, data: { ongoing: true } });
        expect(parseReservationPatch({ ongoing: true }, notOngoing, false, today, now)).toMatchObject({ ok: false, refusal: "forbidden" });
        expect(parseReservationPatch({ ongoing: false }, notOngoing, false, today, now)).toEqual({ ok: true, deadlineMoved: false, data: {} });
    });
});

it("judgeProgramYear derives the year, and takes one from the Board when the dates cross the boundary", () => {
    const boundary = day("2000-09-01");
    const inside = { startAt: day("2099-10-01"), endAt: day("2099-12-01"), supplied: undefined, current: null, isBoardMember: false };
    const derived = judgeProgramYear(boundary, inside);
    if (!derived.ok) throw new Error("dates inside one year are accepted");
    const crossing = { ...inside, startAt: day("2099-08-01") };
    expect(judgeProgramYear(boundary, crossing)).toMatchObject({ ok: false, refusal: "forbidden" });
    expect(judgeProgramYear(boundary, { ...crossing, isBoardMember: true })).toMatchObject({ ok: false, refusal: "invalid" });
    expect(judgeProgramYear(boundary, { ...crossing, isBoardMember: true, supplied: derived.appliesToYear })).toEqual(derived);
});

it("decisionInputsDrifted reports a change to what the refusals read, and ignores the cap", () => {
    expect(decisionInputsDrifted(run, { ...run, maxParticipants: 4, startAt: new Date(run.startAt) })).toBe(false);
    expect(decisionInputsDrifted(run, { ...run, startAt: day("2099-10-02") })).toBe(true);
    expect(decisionInputsDrifted(run, { ...run, confirmationReminderDays: [7] })).toBe(true);
});

describe("judgeSchedule", () => {
    it("moves an untouched off-sale date with the start, unless the sale has ended", () => {
        expect(judgeSchedule(run, { startAt: "2099-10-08" }, {}, true, today)).toMatchObject({ ok: true, edit: { newOffSaleAt: day("2099-10-08"), datesMoved: true } });
        const saleOver = { ...ended, offSaleAt: null };
        expect(judgeSchedule(saleOver, { startAt: "2099-10-08" }, {}, true, today)).toMatchObject({ ok: true, edit: { newOffSaleAt: run.startAt, rearmSale: false } });
    });

    it("reopens an ended sale only when the Board moves its date later", () => {
        expect(judgeSchedule(ended, { enrollmentStatus: "OPEN" }, {}, true, today)).toMatchObject({ ok: false, refusal: "conflict" });
        expect(judgeSchedule(ended, { enrollmentStatus: "OPEN", offSaleAt: "2099-09-20" }, {}, true, today)).toMatchObject({ ok: true, edit: { rearmSale: true, saleDates: { saleEndedAt: null } } });
        expect(judgeSchedule(ended, { offSaleAt: "2099-09-20" }, {}, false, today)).toMatchObject({ ok: false, refusal: "forbidden" });
    });
});

it("a new variant or a program made free starts its stock bookkeeping again", () => {
    const resets = (patch: Parameters<typeof judgeStoreEdit>[1]) => {
        const judged = judgeStoreEdit(run, patch, true);
        return judged.ok && judged.edit.resetsStockBookkeeping;
    };
    expect(resets({ shopifyVariantId: "v-2" })).toBe(true);
    expect(resets({ shopifyVariantId: "v-1" })).toBe(false);
    expect(resets({ orgMemberPrice: null, nonOrgMemberPrice: null })).toBe(true);
});

it("programChanges writes only what the patch sent, and clears public visibility with the members-only flag", () => {
    const current = { ...run, orgMemberOnly: true, publiclyVisible: true };
    const schedule = judgeSchedule(current, {}, {}, true, today);
    const store = judgeStoreEdit(current, {}, true);
    if (!schedule.ok || !store.ok) throw new Error("the empty patch is accepted");
    const input = { current, newName: undefined, leadMentorId: undefined, newAppliesToYear: undefined, schedule: schedule.edit, store: store.edit, reservation: {}, isSysAdminOrBoard: true };
    expect(programChanges({ ...input, patch: {} })).toEqual({});
    expect(programChanges({ ...input, patch: { orgMemberOnly: false } })).toEqual({ orgMemberOnly: false, publiclyVisible: false });
});

describe("judgeReservedPlaces", () => {
    const moved = (confirmationDeadline: Date | null) => ({ data: { confirmationDeadline }, deadlineMoved: true });

    it("keeps reservations on, and a deadline set, while places are reserved", () => {
        expect(judgeReservedPlaces(run, { data: { reservationsEnabled: false }, deadlineMoved: false }, 2, true, today)).toMatchObject({ refusal: "conflict" });
        expect(judgeReservedPlaces(run, moved(null), 1, true, today)).toMatchObject({ refusal: "conflict", message: "1 place is reserved on this run, so it keeps a confirmation deadline." });
        expect(judgeReservedPlaces(run, moved(null), 0, false, today)).toBeNull();
    });

    it("asks for the warnings of a deadline already here to be confirmed, once", () => {
        expect(judgeReservedPlaces(run, moved(today), 1, false, today)).toMatchObject({ refusal: "acknowledge" });
        expect(judgeReservedPlaces(run, moved(today), 1, true, today)).toBeNull();
    });
});

describe("capacityStockChange", () => {
    const cap = (maxParticipants: number | null, over: Partial<Program> = {}) => ({ ...run, maxParticipants, ...over });

    it("pushes the difference, and after the sale ends only a cut", () => {
        expect(capacityStockChange(cap(10), cap(12), false, today)).toEqual({ kind: "adjust", delta: 2 });
        expect(capacityStockChange(cap(10), { ...ended, maxParticipants: 12 }, false, today)).toBeNull();
        expect(capacityStockChange(cap(10), { ...ended, maxParticipants: 8 }, false, today)).toEqual({ kind: "adjust", delta: -2 });
    });

    it("sets the stock when the sale reopens, and reports a cap added or removed", () => {
        expect(capacityStockChange(cap(10), cap(10), true, today)).toEqual({ kind: "set", capacity: 10 });
        expect(capacityStockChange(cap(10), cap(null), true, today)).toEqual({ kind: "tracking-changed" });
        expect(capacityStockChange(cap(null), cap(null), false, today)).toBeNull();
        expect(capacityStockChange(cap(10), cap(12, { shopifyVariantId: null }), true, today)).toBeNull();
    });
});
