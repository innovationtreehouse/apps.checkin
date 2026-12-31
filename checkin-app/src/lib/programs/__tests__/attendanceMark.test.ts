import { judgeAbsent, judgePresent } from "@/lib/programs/rules/attendanceMark";

type TestVisit = Parameters<typeof judgePresent>[0][number] & { id: number };

const at = (time: string) => new Date(`2026-06-10T${time}Z`);
const session = { id: 5, startAt: at("18:00:00"), endAt: at("20:00:00") };
const marked = { arrivedAt: at("18:00:00"), departedAt: at("20:00:00") };

/** A closed badged visit on the session, unless overridden. */
const visit = (id: number, overrides: Partial<TestVisit> = {}): TestVisit => ({
    id, arrivedAt: at("18:05:00"), departedAt: at("19:55:00"), arrivedVia: "SCANNER", associatedEventId: session.id, ...overrides,
});

describe("judgeAbsent", () => {
    const badged = visit(1);
    const typed = visit(2, { arrivedVia: "TYPED" });
    const leadMarked = visit(3, { arrivedVia: "LEAD_MARKED" });
    const untagged = visit(4, { arrivedVia: null });
    const open = visit(5, { departedAt: null });

    it.each([
        ["badged and typed visits together", [badged, typed, leadMarked, untagged], { ok: true, detach: [badged], tombstone: [typed, leadMarked, untagged] }],
        ["no visit", [], { ok: true, detach: [], tombstone: [] }],
        ["an open visit beside a closed one", [typed, open], { ok: false }],
    ])("%s", (_case, visits, expected) => {
        expect(judgeAbsent(visits)).toEqual(expected);
    });
});

describe("judgePresent", () => {
    const open = visit(1, { departedAt: null });
    const closed = visit(2);
    const secondClosed = visit(3);
    const badgedUnlinked = visit(4, { associatedEventId: null });
    const openUnlinked = visit(5, { associatedEventId: null, departedAt: null, arrivedVia: "TYPED" });
    const corrected = { outcome: "corrected", visit: closed, arrivalMoved: true };

    it.each([
        ["an open visit on the session", [open], { outcome: "left_open" }],
        ["an open visit on the session, listed after a closed one", [closed, open], { outcome: "left_open" }],
        ["a closed visit on the session", [closed], corrected],
        ["two closed visits on the session: the first listed", [closed, secondClosed], corrected],
        ["a visit on the session, listed after a covering one", [badgedUnlinked, closed], corrected],
        ["an unlinked badged visit covering the session", [badgedUnlinked], { outcome: "linked", visit: badgedUnlinked }],
        ["an unlinked open visit overlapping the marked times", [openUnlinked], { outcome: "linked", visit: openUnlinked }],
        ["two covering visits: the first listed", [openUnlinked, badgedUnlinked], { outcome: "linked", visit: openUnlinked }],
        ["an unlinked typed visit, closed", [visit(6, { associatedEventId: null, arrivedVia: "TYPED" })], { outcome: "created" }],
        ["an unlinked badged visit that ended before the session", [visit(7, { associatedEventId: null, arrivedAt: at("16:00:00"), departedAt: at("18:00:00") })], { outcome: "created" }],
        ["an unlinked open visit that began after the marked times", [visit(8, { associatedEventId: null, departedAt: null, arrivedAt: at("20:00:00") })], { outcome: "created" }],
        ["a badged visit linked to another session", [visit(9, { associatedEventId: 6 })], { outcome: "created" }],
        ["no visit", [], { outcome: "created" }],
    ])("%s", (_case, visits, expected) => {
        expect(judgePresent(visits, session, marked)).toEqual(expected);
    });

    it("tests a badged visit against the session and an open one against the marked times", () => {
        const later = { arrivedAt: at("21:00:00"), departedAt: at("22:00:00") };
        const openLater = visit(10, { associatedEventId: null, departedAt: null, arrivedVia: "TYPED", arrivedAt: at("21:30:00") });
        expect(judgePresent([badgedUnlinked], session, later)).toEqual({ outcome: "linked", visit: badgedUnlinked });
        expect(judgePresent([openLater], session, later)).toEqual({ outcome: "linked", visit: openLater });
    });

    it.each([
        ["the same time", "18:05:20", false],
        ["seconds, inside the minute", "18:05:00", false],
        ["a minute", "18:06:20", true],
        ["seconds, into the next minute", "18:06:00", true],
    ])("an arrival moved by %s", (_case, time, arrivalMoved) => {
        const stored = visit(1, { arrivedAt: at("18:05:20") });
        expect(judgePresent([stored], session, { ...marked, arrivedAt: at(time) })).toEqual({ outcome: "corrected", visit: stored, arrivalMoved });
    });
});
