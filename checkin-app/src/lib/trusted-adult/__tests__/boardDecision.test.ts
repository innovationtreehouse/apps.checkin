import { approvalEndOf, decisionInputRefusal, decisionOutcome, denialNotice, type ApprovalFacts, type DecideInput } from "@/lib/trusted-adult/rules/boardDecision";

const now = new Date("2099-03-01T15:00:00Z");
const today = new Date("2099-03-01T06:00:00Z");
const end = new Date("2100-02-01T12:00:00Z");
const facts: ApprovalFacts = { householdDenied: false, end, earliest: today };
const beforeToday = new Date(today.getTime() - 1);

const PENDING = "PENDING_BOARD_REVIEW";
const NOT_AWAITING = { ok: false, code: "wrong_phase", message: "This review is not awaiting board review." };
const HOUSEHOLD_DENIED = { ok: false, code: "wrong_phase", message: "This household has been denied membership, so its trusted-adult review cannot be approved." };
const LAPSED = { ok: false, code: "wrong_phase", message: "This approval would already have lapsed — deny it and the family renews." };

describe("decisionInputRefusal", () => {
    const NOTE_NEEDED = {
        code: "bad_input",
        message: "A shared note (what keyholders & program leads should know, e.g. who can pick up whom) is required to approve.",
    };

    it.each<[string, DecideInput, object | null]>([
        ["an approval with no shared note", { decision: "APPROVE" }, NOTE_NEEDED],
        ["an approval with a null shared note", { decision: "APPROVE", sharedNote: null }, NOTE_NEEDED],
        ["an approval with a blank shared note", { decision: "APPROVE", sharedNote: "  " }, NOTE_NEEDED],
        ["an approval with a shared note", { decision: "APPROVE", sharedNote: "May pick up." }, null],
        ["a denial with no note", { decision: "DENY" }, null],
        ["a request for more with no note", { decision: "REQUEST_INFO" }, null],
        ["an unknown decision", { decision: "POSTPONE" as DecideInput["decision"] }, { code: "bad_input", message: "Unknown decision." }],
    ])("%s", (_what, input, refusal) => {
        expect(decisionInputRefusal(input)).toEqual(refusal);
    });
});

describe("approvalEndOf", () => {
    const createdAt = now;
    const yearFromSubmission = new Date("2100-03-01T15:00:00Z");
    const inForce = new Date("2099-06-10T12:00:00Z");
    const yearFromInForce = new Date("2100-06-10T12:00:00Z");

    it.each<[string, string, Date | null, Date]>([
        ["an INITIAL review: a year from submission", "INITIAL", null, yearFromSubmission],
        ["a RENEWAL in force: a year from the earlier end", "RENEWAL", inForce, yearFromInForce],
        ["a RENEWAL on the earlier approval's last day: a year from the earlier end", "RENEWAL", today, new Date("2100-03-01T06:00:00Z")],
        ["a RENEWAL after a lapse: a year from submission", "RENEWAL", beforeToday, yearFromSubmission],
        ["a MODIFIED review in force: the earlier end", "MODIFIED", inForce, inForce],
        ["a MODIFIED review on the earlier approval's last day: the earlier end", "MODIFIED", today, today],
        ["a MODIFIED review after a lapse: a year from submission", "MODIFIED", beforeToday, yearFromSubmission],
        ["a MODIFIED review with no earlier end: a year from submission", "MODIFIED", null, yearFromSubmission],
    ])("%s", (_what, kind, previousEnd, expected) => {
        expect(approvalEndOf({ kind, createdAt, previousEnd, earliest: today })).toEqual(expected);
    });

    it("counts a year as 365 days and leaves the dates it was given alone", () => {
        const leapYearStart = new Date("2096-01-01T00:00:00Z");
        expect(approvalEndOf({ kind: "INITIAL", createdAt: leapYearStart, previousEnd: null, earliest: leapYearStart })).toEqual(new Date("2096-12-31T00:00:00Z"));
        expect(leapYearStart).toEqual(new Date("2096-01-01T00:00:00Z"));
    });
});

describe("decisionOutcome", () => {
    const approve = { decision: "APPROVE" as const, sharedNote: "May pick up.", approval: facts };
    const deny = { decision: "DENY" as const };
    const requestInfo = { decision: "REQUEST_INFO" as const };

    it("approves from now until the end it is given", () => {
        expect(decisionOutcome(PENDING, approve, now)).toEqual({
            ok: true,
            status: "APPROVED",
            columns: { decision: "APPROVE", decisionNote: null, effectiveFrom: now, reviewBy: end, sharedNote: "May pick up." },
        });
    });

    it("denies, writing no approval columns", () => {
        expect(decisionOutcome(PENDING, deny, now)).toEqual({ ok: true, status: "DENIED", columns: { decision: "DENY", decisionNote: null } });
    });

    it("asks the family for more, writing no approval columns", () => {
        expect(decisionOutcome(PENDING, requestInfo, now)).toEqual({
            ok: true, status: "PENDING_SUBJECT_ACTION", columns: { decision: "REQUEST_INFO", decisionNote: null },
        });
    });

    describe.each(["PENDING_SUBJECT_ACTION", "APPROVED", "DENIED", "EXPIRED", "REVOKED", "SUPERSEDED"])("on a review that is %s", (status) => {
        it.each([approve, deny, requestInfo])("refuses $decision", (deciding) => {
            expect(decisionOutcome(status, deciding, now)).toEqual(NOT_AWAITING);
        });
    });

    it("refuses only an approval for a denied household, whose denial and request for more take no such fact", () => {
        expect(decisionOutcome(PENDING, { ...approve, approval: { ...facts, householdDenied: true } }, now)).toEqual(HOUSEHOLD_DENIED);
    });

    it("refuses an approval that ends before today, and allows one that ends today", () => {
        expect(decisionOutcome(PENDING, { ...approve, approval: { ...facts, end: beforeToday } }, now)).toEqual(LAPSED);
        expect(decisionOutcome(PENDING, { ...approve, approval: { ...facts, end: today } }, now)).toMatchObject({ ok: true, columns: { reviewBy: today } });
    });

    it("names the status first, then the denied household, then the lapse", () => {
        const allWrong = { ...approve, approval: { householdDenied: true, end: beforeToday, earliest: today } };
        expect(decisionOutcome("DENIED", allWrong, now)).toEqual(NOT_AWAITING);
        expect(decisionOutcome(PENDING, allWrong, now)).toEqual(HOUSEHOLD_DENIED);
    });

    it.each([
        ["  Seen on file. ", "Seen on file."],
        ["  ", null],
        ["", null],
        [null, null],
        [undefined, null],
    ])("stores the private note %p as %p on every decision", (note, decisionNote) => {
        for (const deciding of [approve, deny, requestInfo]) {
            expect(decisionOutcome(PENDING, { ...deciding, note }, now)).toMatchObject({ ok: true, columns: { decisionNote } });
        }
    });

    it("trims the shared note", () => {
        expect(decisionOutcome(PENDING, { ...approve, sharedNote: "  May pick up. " }, now)).toMatchObject({ columns: { sharedNote: "May pick up." } });
    });
});

describe("denialNotice", () => {
    it.each<[string, Parameters<typeof denialNotice>[0], ReturnType<typeof denialNotice>]>([
        ["earlier approvals revoked too", { priorRevoked: true, live: null }, { template: "trustedAdult.deniedRevoked" }],
        ["an approval still in force", { priorRevoked: false, live: { lastDay: "2099-06-10" } }, { template: "trustedAdult.changeNotApproved", until: " (valid until 2099-06-10)" }],
        ["an approval in force with no end", { priorRevoked: false, live: { lastDay: null } }, { template: "trustedAdult.changeNotApproved", until: "" }],
        ["nothing left in force", { priorRevoked: false, live: null }, { template: "trustedAdult.notApproved" }],
    ])("%s", (_what, denial, notice) => {
        expect(denialNotice(denial)).toEqual(notice);
    });
});
