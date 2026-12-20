import { classifySigning, type SigningCopy, type SigningFacts, type SigningRequestRow } from "@/lib/membership/signingDrift";
import { SIGNING_DRIFT_CLASSES, driftClass, onProblems } from "@/lib/lifecycleDriftClasses";

const T = new Date("2026-11-01T12:00:00Z");

/** An adult's agreement, sent and claimed. */
const agreement: SigningCopy = {
    id: 5,
    kind: "PERSON_AGREEMENT",
    status: "PENDING_EXTERNAL_ACTION",
    orgMembershipId: 10,
    subjectPersonId: 7,
    agreementVersion: 3,
    agreementSha256: "abc",
    zohoEnvelopeId: "env",
    zohoActionId: "act",
    zohoClaimedAt: T,
    zohoSignerPersonId: 7,
    contractSignedAt: null,
    signatureSource: null,
};

/** Its request as the copier writes it: the household dropped, the claimer copied. */
const request: SigningRequestRow = {
    id: 5,
    document: "MEMBERSHIP",
    orgMembershipId: null,
    subjectPersonId: 7,
    agreementVersion: 3,
    agreementSha256: "abc",
    zohoEnvelopeId: "env",
    zohoActionId: "act",
    zohoClaimedAt: new Date(T.getTime()),
    claimedById: 7,
    contractSignedAt: null,
    signedById: null,
    signatureSource: null,
    archivedAt: null,
    archivedReason: null,
};

const application: SigningCopy = { ...agreement, id: 6, kind: "INITIAL", subjectPersonId: null, zohoClaimedAt: null, zohoSignerPersonId: null, zohoEnvelopeId: null, zohoActionId: null };
const applicationRequest: SigningRequestRow = { ...request, id: 60, orgMembershipId: 10, subjectPersonId: null, zohoClaimedAt: null, claimedById: null, zohoEnvelopeId: null, zohoActionId: null };
const boardClose: SigningFacts = { closeAudit: { reason: null, actorSystem: null }, resignHeld: false };

describe("classifySigning", () => {
    it("finds nothing on a request that matches its row", () => {
        expect(classifySigning(agreement, request)).toEqual([]);
        expect(classifySigning(application, applicationRequest)).toEqual([]);
    });

    it("compares only whether the request is closed, not when", () => {
        const closed = { ...agreement, status: "ARCHIVED" as const };
        expect(classifySigning(closed, { ...request, archivedAt: new Date(0), archivedReason: "RECALL" })).toEqual([]);
    });

    const drift: [string, SigningCopy, SigningRequestRow | null][] = [
        ["an agreement with no request", agreement, null],
        ["an open application with no request", application, null],
        ["a claimer cleared by a person merge", agreement, { ...request, claimedById: null }],
        ["a signature not copied", { ...agreement, contractSignedAt: T }, request],
        ["a Board-recorded signature that names a signer", { ...agreement, contractSignedAt: T, zohoSignerPersonId: null }, { ...request, contractSignedAt: T, claimedById: null, signedById: 7 }],
        ["the household kept on a person's request", agreement, { ...request, orgMembershipId: 10 }],
        ["a Key Volunteer agreement copied as a membership one", { ...agreement, kind: "KEY_VOLUNTEER_AGREEMENT" }, request],
        ["a closed agreement whose request is open", { ...agreement, status: "ARCHIVED" }, request],
        ["an open agreement whose request is closed", agreement, { ...request, archivedAt: T, archivedReason: "BOARD" }],
        ["a closed request with no reason", { ...agreement, status: "ARCHIVED" }, { ...request, archivedAt: T }],
        ["a closed application whose request stays open with no re-sign owed", { ...application, status: "ARCHIVED" }, applicationRequest],
    ];
    it.each(drift)("signing-request-disagrees: %s", (_, copy, req) => {
        expect(classifySigning(copy, req, boardClose)).toEqual(["signing-request-disagrees"]);
    });

    it("needs no request for an active or closed application with no signing data", () => {
        expect(classifySigning({ ...application, status: "ACTIVE", agreementVersion: null, agreementSha256: null }, null)).toEqual([]);
    });

    it("signing-request-ownerless: a person's agreement copied with nobody to sign it", () => {
        expect(classifySigning({ ...agreement, subjectPersonId: null }, { ...request, subjectPersonId: null })).toEqual(["signing-request-ownerless"]);
    });

    it("lists a merge-cleared subject once, as the disagreement the re-copy fixes", () => {
        expect(classifySigning(agreement, { ...request, subjectPersonId: null })).toEqual(["signing-request-disagrees"]);
    });

    describe("signing-close-defaulted-board", () => {
        const closed = { ...agreement, status: "ARCHIVED" as const };
        const board = { ...request, archivedAt: T, archivedReason: "BOARD" as const };
        it.each([
            ["no close audit row", null],
            ["an unrecognised reason", { reason: "something else", actorSystem: null }],
            ["a reason the copy maps elsewhere", { reason: "Key Volunteer role removed", actorSystem: null }],
            ["the lead close", { reason: null, actorSystem: "system:person-agreement-close-on-lead" }],
        ])("a Board close with %s", (_, closeAudit) => {
            expect(classifySigning(closed, board, { closeAudit, resignHeld: false })).toEqual(["signing-close-defaulted-board"]);
        });

        it("accepts a Board close its audit row records with no reason", () => {
            expect(classifySigning(closed, board, boardClose)).toEqual([]);
        });
    });

    describe("known-request-held-for-resign", () => {
        const closed = { ...application, status: "ARCHIVED" as const };
        it("lists an unsigned request held while the household owes a re-sign", () => {
            expect(classifySigning(closed, applicationRequest, { closeAudit: null, resignHeld: true })).toEqual(["known-request-held-for-resign"]);
        });

        it("counts a signed request held open as disagreeing", () => {
            const signed = { ...closed, contractSignedAt: T };
            expect(classifySigning(signed, { ...applicationRequest, contractSignedAt: T }, { closeAudit: null, resignHeld: true })).toEqual(["signing-request-disagrees"]);
        });
    });

    it("routes every gate class to Problems and the known class off it", () => {
        for (const [name, cls] of Object.entries(SIGNING_DRIFT_CLASSES)) {
            expect(driftClass(name)).toBe(cls);
            expect(onProblems(cls.tier)).toBe(cls.tier === "gate");
        }
    });
});
