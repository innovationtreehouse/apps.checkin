import { adultInput, answeredChanges, openReviewRefusal, renewalRefusal, resetRefusal } from "@/lib/trusted-adult/rules/reviewRequests";

const timeZone = "America/Chicago";
// Noon in Chicago on 20 February 2027.
const now = new Date("2027-02-20T18:00:00Z");
const wrongPhase = (message: string) => ({ code: "wrong_phase", message });

describe("adultInput", () => {
    const input = { trustedAdultName: " Gran ", trustedAdultPhone: " 312-555-0100 ", trustedAdultEmail: " ", familyContext: " May pick up. " };
    const nameless = "The trusted adult's name is required.";
    const contactless = "Enter a phone number or an email for the trusted adult.";
    const contextless = "Tell the board what this adult may or may not do.";

    it("trims the facts and stores a blank contact as null", () => {
        expect(adultInput(input)).toEqual({ ok: true, adult: { name: "Gran", phone: "312-555-0100", email: null, context: "May pick up." } });
    });

    it.each([
        ["everything missing: the name first", { trustedAdultName: " ", trustedAdultPhone: null, familyContext: " " }, nameless],
        ["no contact and no context: the contact first", { trustedAdultPhone: null, familyContext: " " }, contactless],
        ["a malformed email", { trustedAdultEmail: "not-an-email", familyContext: "" }, "That email address doesn't look right."],
        ["a malformed phone", { trustedAdultPhone: "123" }, "That phone number doesn't look right."],
        ["no context", { familyContext: " " }, contextless],
        ["a name the request left out", { trustedAdultName: undefined as unknown as string }, nameless],
        ["a context the request left out", { familyContext: undefined as unknown as string }, contextless],
    ])("refuses %s", (_label, change, message) => {
        expect(adultInput({ ...input, ...change })).toEqual({ ok: false, code: "bad_input", message });
    });
});

const alreadyOpen = { code: "already_open", message: "A review for this trusted adult is already in progress." };

describe("openReviewRefusal", () => {
    it.each(["PENDING_BOARD_REVIEW", "PENDING_SUBJECT_ACTION"] as const)("refuses beside a %s review", (status) => {
        expect(openReviewRefusal({ status })).toEqual(alreadyOpen);
    });

    it.each(["APPROVED", "DENIED", "EXPIRED", "REVOKED", "SUPERSEDED"] as const)("allows one after a %s review", (status) => {
        expect(openReviewRefusal({ status })).toBeNull();
    });

    it("allows one with no review on file", () => {
        expect(openReviewRefusal(null)).toBeNull();
    });
});

describe("renewalRefusal", () => {
    const facts = { latest: { status: "APPROVED" as const }, householdDenied: false, approvedUntil: null, now, timeZone };
    const denied = wrongPhase("This household has been denied membership, so this trusted adult cannot be renewed.");
    // 22 March is 30 days after 20 February; clocks change on 14 March.
    const thirtieth = new Date("2027-03-23T04:59:59Z");
    const thirtyFirst = new Date("2027-03-23T05:00:00Z");
    const tooEarly = wrongPhase("This approval runs until 2027-03-23. You can renew it from 30 days before then.");

    it.each([
        ["an open review on a denied household: the open review first", { latest: { status: "PENDING_BOARD_REVIEW" as const }, householdDenied: true, approvedUntil: thirtyFirst }, alreadyOpen],
        ["a denied household whose approval runs on: the denial first", { householdDenied: true, approvedUntil: thirtyFirst }, denied],
        ["the 31st day before the end", { approvedUntil: thirtyFirst }, tooEarly],
        ["the 30th day before the end", { approvedUntil: thirtieth }, null],
        ["no live approval", {}, null],
        ["no review at all", { latest: null }, null],
    ])("%s", (_label, change, expected) => {
        expect(renewalRefusal({ ...facts, ...change })).toEqual(expected);
    });
});

describe("answeredChanges", () => {
    const gran = { name: "Gran", phone: "3125550100", email: "gran@example.com", context: "May pick up." };
    const adult = { trustedAdultName: gran.name, trustedAdultPhone: gran.phone, trustedAdultEmail: gran.email, familyContext: gran.context };
    const asked = { id: 9, status: "PENDING_SUBJECT_ACTION" as const, proposedName: null, proposedPhone: null, proposedEmail: null, proposedContext: null };
    const facts = { latest: asked, householdDenied: false, adult, next: gran, reply: null };
    const proposedGran = { proposedName: gran.name, proposedPhone: gran.phone, proposedEmail: gran.email, proposedContext: gran.context };
    const notAsked = { ok: false, ...wrongPhase("The board hasn't asked for more information on this trusted adult.") };
    const nothingNew = { ok: false, code: "bad_input", message: "Add a reply for the board or change the details." };

    it.each([
        ["no review", { latest: null, householdDenied: true }, notAsked],
        ["a review waiting on the board, on a denied household", { latest: { ...asked, status: "PENDING_BOARD_REVIEW" as const }, householdDenied: true }, notAsked],
        ["a denied household with nothing new to say: the denial first", { householdDenied: true }, { ok: false, ...wrongPhase("This household has been denied membership, so this answer cannot be sent to the board.") }],
        ["the same details and no reply", {}, nothingNew],
        ["the details of an earlier proposal and no reply", { latest: { ...asked, ...proposedGran }, adult: { ...adult, trustedAdultName: "Nan" } }, nothingNew],
    ])("refuses %s", (_label, change, expected) => {
        expect(answeredChanges({ ...facts, ...change })).toEqual(expected);
    });

    it("writes a reply alone", () => {
        expect(answeredChanges({ ...facts, reply: "Weekdays." })).toMatchObject({ ok: true, changed: false, answer: { familyReply: "Weekdays." } });
        expect(answeredChanges({ ...facts, reply: "Weekdays." })).not.toHaveProperty("answer.proposedName");
    });

    it.each([
        ["name", { name: "Nan" }, { proposedName: "Nan" }],
        ["phone", { phone: null }, { proposedPhone: null }],
        ["email", { email: null }, { proposedEmail: null }],
        ["context", { context: "Mondays only." }, { proposedContext: "Mondays only." }],
    ])("writes all four facts when only the %s changed, and no reply", (_label, change, proposed) => {
        expect(answeredChanges({ ...facts, next: { ...gran, ...change } })).toEqual({ ok: true, reviewId: 9, changed: true, answer: { ...proposedGran, ...proposed } });
    });

    it("writes a reply and a change together", () => {
        expect(answeredChanges({ ...facts, next: { ...gran, name: "Nan" }, reply: "Renamed." })).toEqual({
            ok: true, reviewId: 9, changed: true, answer: { familyReply: "Renamed.", ...proposedGran, proposedName: "Nan" },
        });
    });

    it("compares with an earlier proposal, not the adult: going back to the adult's own details is a change", () => {
        expect(answeredChanges({ ...facts, latest: { ...asked, ...proposedGran, proposedName: "Nan" } })).toMatchObject({ ok: true, changed: true });
    });

    it("reads a proposal without a phone as no phone, not the adult's own", () => {
        const latest = { ...asked, ...proposedGran, proposedPhone: null };
        expect(answeredChanges({ ...facts, latest })).toMatchObject({ ok: true, changed: true });
        expect(answeredChanges({ ...facts, latest, next: { ...gran, phone: null } })).toEqual(nothingNew);
    });
});

describe("resetRefusal", () => {
    const today = new Date("2027-02-20T06:00:00Z");
    const yesterday = new Date("2027-02-20T05:59:59Z");
    const approved = { id: 9, status: "APPROVED" as const, reviewBy: today, proposedName: null };
    const facts = { review: approved, latestId: 9, householdDenied: false, now, timeZone };
    const outdated = wrongPhase("This review is out of date — reload the page.");
    const withdrawn = wrongPhase("This trusted adult was withdrawn or revoked — the household has to resubmit them.");
    const expired = wrongPhase("This approval has expired — the family renews it, and the renewal comes to the Board as a new review.");
    const undecided = wrongPhase("Only an approved or denied review can be reset.");
    const promoted = wrongPhase("This approved change is already on the trusted adult, so it can't be reset. Revoke the approval and the family resubmits.");
    const denied = wrongPhase("This household has been denied membership, so its trusted-adult review cannot be reset.");

    // Each refusal row also meets every later one it can.
    it.each([
        ["an older, revoked review", { review: { ...approved, status: "REVOKED" as const, proposedName: "Nan" }, latestId: 10, householdDenied: true }, outdated],
        ["no latest review", { latestId: undefined }, outdated],
        ["a revoked change on a denied household", { review: { ...approved, status: "REVOKED" as const, proposedName: "Nan" }, householdDenied: true }, withdrawn],
        ["an expired change on a denied household", { review: { ...approved, status: "EXPIRED" as const, proposedName: "Nan" }, householdDenied: true }, expired],
        ["an approved change whose last day was yesterday", { review: { ...approved, reviewBy: yesterday, proposedName: "Nan" }, householdDenied: true }, expired],
        ["an approval with no end", { review: { ...approved, reviewBy: null } }, expired],
        ["a review waiting on the board, on a denied household", { review: { ...approved, status: "PENDING_BOARD_REVIEW" as const, proposedName: "Nan" }, householdDenied: true }, undecided],
        ["a review waiting on the family", { review: { ...approved, status: "PENDING_SUBJECT_ACTION" as const } }, undecided],
        ["a superseded approval", { review: { ...approved, status: "SUPERSEDED" as const } }, undecided],
        ["an approved change on a denied household", { review: { ...approved, proposedName: "Nan" }, householdDenied: true }, promoted],
        ["an approval on a denied household", { householdDenied: true }, denied],
        ["a denial on a denied household", { review: { ...approved, status: "DENIED" as const }, householdDenied: true }, denied],
        ["an approval on its last day", {}, null],
        ["a denied change", { review: { ...approved, status: "DENIED" as const, reviewBy: null, proposedName: "Nan" } }, null],
    ])("%s", (_label, change, expected) => {
        expect(resetRefusal({ ...facts, ...change })).toEqual(expected);
    });
});
