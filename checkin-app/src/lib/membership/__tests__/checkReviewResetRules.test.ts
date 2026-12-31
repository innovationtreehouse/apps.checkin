import { calendarDay } from "@/lib/time";
import { ALL_STATUSES, type ProcessStatus } from "@/lib/membership/lifecycle";
import { WRONG_PERSON_CLOSE, lastWrongPersonClose, reopenRefusal, resetRequestRefusal, resetTarget, undoRefusal } from "@/lib/membership/rules/checkReviewReset";

const at = new Date(0);
const waiting = {
    kind: "PERSON_BG" as const,
    status: "PENDING_BG_REVIEW" as ProcessStatus,
    bgConsentAt: at as Date | null,
    bgClearedAt: null as Date | null,
    paidAt: null as Date | null,
    contractSignedAt: null as Date | null,
    subjectPersonId: 5 as number | null,
    requestedForHouseholdId: 50 as number | null,
};
const blocked = { ...waiting, status: "BLOCKED" as const };
const application = { ...waiting, kind: "INITIAL" as const, subjectPersonId: null, requestedForHouseholdId: null };
const blockedApplication = { ...application, status: "BLOCKED" as const };

describe("undoRefusal", () => {
    const none = { code: "not_undoable", message: "You have no attestation on this application to undo." };
    const rejection = { code: "not_undoable", message: "A rejection cannot be undone. Ask the board to reset the review." };
    const cleared = { code: "not_undoable", message: "This background check has already cleared, so the approval cannot be undone." };
    const notWaiting = { code: "wrong_phase", message: "This application is no longer awaiting background-check review." };

    it.each([
        ["allows an approval on a waiting review", waiting, "APPROVE" as const, null],
        ["refuses a reviewer with no attestation", waiting, null, none],
        ["refuses a rejection", blocked, "REJECT" as const, rejection],
        ["refuses a cleared check", { ...waiting, status: "ACTIVE" as const, bgClearedAt: at }, "APPROVE" as const, cleared],
        ["refuses an approval on a review another reviewer blocked", blocked, "APPROVE" as const, notWaiting],
        ["refuses an approval on a closed review", { ...waiting, status: "ARCHIVED" as const }, "APPROVE" as const, notWaiting],
        ["refuses a review whose check has not started", { ...waiting, bgConsentAt: null }, "APPROVE" as const, notWaiting],
        ["refuses an approval on a household application", application, "APPROVE" as const, notWaiting],
        ["gives no attestation before a cleared check", { ...waiting, bgClearedAt: at }, null, none],
        ["gives no attestation before a review not waiting", blocked, null, none],
        ["gives the rejection before a cleared check", { ...waiting, bgClearedAt: at }, "REJECT" as const, rejection],
        ["gives the cleared check before a review not waiting", { ...blocked, bgClearedAt: at }, "APPROVE" as const, cleared],
    ])("%s", (_label, review, ownResult, expected) => {
        expect(undoRefusal(review, ownResult)).toEqual(expected);
    });
});

describe("resetRequestRefusal", () => {
    const notReviewed = { code: "wrong_phase", message: "This application is decided by its people's check reviews. Reset the person's check review instead." };
    const notWrongPerson = { code: "invalid_input", message: "Only a check review a household asked for, with a person named, can be reset as the wrong person." };
    const unnamed = { ...waiting, subjectPersonId: null };
    const unasked = { ...waiting, requestedForHouseholdId: null };

    it.each([
        ["allows a check review", waiting, false, false, null],
        ["allows a check review in any status, which resetTarget judges", { ...waiting, status: "ACTIVE" as const }, false, false, null],
        ["allows an unnamed review nobody asked for", { ...unnamed, requestedForHouseholdId: null }, false, false, null],
        ["allows an application blocked by its own rejection", blockedApplication, false, false, null],
        ["refuses an application blocked by a check review", blockedApplication, true, false, notReviewed],
        ["refuses an application that is not blocked", application, false, false, notReviewed],
        ["allows a wrong-person reset of a named review a household asked for", waiting, false, true, null],
        ["refuses a wrong-person reset of an unnamed review", unnamed, false, true, notWrongPerson],
        ["refuses a wrong-person reset of a review nobody asked for", unasked, false, true, notWrongPerson],
        ["refuses a wrong-person reset of an application", { ...blockedApplication, subjectPersonId: 5, requestedForHouseholdId: 50 }, false, true, notWrongPerson],
        ["gives the application's refusal before the wrong-person one", application, false, true, notReviewed],
    ])("%s", (_label, process, blockedByCheckReview, wrongPerson, expected) => {
        expect(resetRequestRefusal(process, blockedByCheckReview, wrongPerson)).toEqual(expected);
    });
});

describe("resetTarget", () => {
    const refused = { ok: false, code: "wrong_phase", message: "This background-check review is neither blocked nor still in progress." };
    const to = (status: ProcessStatus, clearsSubject = false) => ({ ok: true, status, clearsSubject });

    it.each(ALL_STATUSES.map((status) => [status, status === "BLOCKED" || status === "PENDING_BG_REVIEW" ? to("PENDING_BG_REVIEW") : refused] as const))(
        "judges a check review at %s", (status, expected) => {
            expect(resetTarget({ ...waiting, status }, false, false)).toEqual(expected);
        },
    );

    it.each(ALL_STATUSES.map((status) => [status, status === "BLOCKED" ? to("PENDING_EXTERNAL_ACTION") : refused] as const))(
        "judges a household application at %s", (status, expected) => {
            expect(resetTarget({ ...application, status }, false, false)).toEqual(expected);
        },
    );

    it.each([
        ["refuses a review whose check has not started", { ...waiting, bgConsentAt: null }, false, false, refused],
        ["refuses a cleared review", { ...waiting, bgClearedAt: at }, false, false, refused],
        ["refuses a wrong-person reset of a closed review", { ...waiting, status: "ARCHIVED" as const }, false, true, refused],
        ["resets a blocked review whose check has not started", { ...blocked, bgConsentAt: null }, false, false, to("PENDING_BG_REVIEW")],
        ["sends a signed, unpaid application with its check started to payment", { ...blockedApplication, contractSignedAt: at }, true, false, to("PENDING_PAYMENT")],
        ["sends a signed, unpaid application with its check not started to the external step", { ...blockedApplication, contractSignedAt: at }, false, false, to("PENDING_EXTERNAL_ACTION")],
        ["holds a paid, signed application for its check", { ...blockedApplication, contractSignedAt: at, paidAt: at }, false, false, to("PENDING_BG_CLEARANCE")],
        ["clears the person on a wrong-person reset of a waiting review", waiting, false, true, to("PENDING_BG_REVIEW", true)],
        ["clears the person on a wrong-person reset of a blocked review", blocked, false, true, to("PENDING_BG_REVIEW", true)],
        ["has nobody to clear on an unnamed review", { ...waiting, subjectPersonId: null }, false, true, to("PENDING_BG_REVIEW")],
    ])("%s", (_label, review, checkStarted, wrongPerson, expected) => {
        expect(resetTarget(review, checkStarted, wrongPerson)).toEqual(expected);
    });
});

describe("reopenRefusal", () => {
    const closedOn = calendarDay(2099, 2, 10);
    const [before, after] = [calendarDay(2099, 2, 9), calendarDay(2099, 2, 11)];
    const later = { code: "wrong_phase", message: "Another check review (#9) has been opened since, so this one cannot be reopened." };
    const checked = { code: "wrong_phase", message: "A check this review was for has cleared since it was closed, so it cannot be reopened." };

    it.each([
        ["allows a review with no later review and nobody checked", null, [], null],
        ["allows a person with no check date", null, [null], null],
        ["allows a check date the day before the close", null, [before], null],
        ["refuses a check date on the day of the close", null, [closedOn], checked],
        ["refuses a check date after the close", null, [after], checked],
        ["refuses when any one person's check date is on or after the close", null, [before, null, after], checked],
        ["refuses a later review", 9, [before], later],
        ["gives the later review before the check date", 9, [after], later],
    ])("%s", (_label, laterReviewId, checkDates, expected) => {
        expect(reopenRefusal(laterReviewId, checkDates, closedOn)).toEqual(expected);
    });
});

describe("lastWrongPersonClose", () => {
    const wrongPerson = { id: 1, newData: { status: "ARCHIVED", action: WRONG_PERSON_CLOSE } };
    const plain = { id: 2, newData: { status: "ARCHIVED" } };
    const reopened = { id: 3, newData: { status: "PENDING_BG_REVIEW", unarchived: true } };

    it("is the wrong-person close, whatever was recorded since", () => {
        expect(lastWrongPersonClose([wrongPerson])).toBe(wrongPerson);
        expect(lastWrongPersonClose([{ id: 4, newData: null }, wrongPerson])).toBe(wrongPerson);
    });

    it("is null for a review closed another way, or never closed", () => {
        expect(lastWrongPersonClose([plain])).toBeNull();
        expect(lastWrongPersonClose([reopened])).toBeNull();
        expect(lastWrongPersonClose([])).toBeNull();
    });

    it("goes by the last close of a review closed twice for different reasons", () => {
        expect(lastWrongPersonClose([plain, reopened, wrongPerson])).toBeNull();
        expect(lastWrongPersonClose([wrongPerson, reopened, plain])).toBe(wrongPerson);
    });
});
