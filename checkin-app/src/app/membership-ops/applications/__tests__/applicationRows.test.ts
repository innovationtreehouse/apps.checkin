import {
  applicationsFor, blockedCount, cancelRefusal, closable, dismissable, heldRejectionRefusal, householdCheckStarted, processLabel, reopenRefusal,
  resetRefusal, reviewCountsToward, reviewRejection, reviewsFor, signatureCancellable, statusColor, statusLabel, wrongPersonCloseRefusal, type ProcessRow,
} from "../applicationRows";

const base: ProcessRow = {
  id: 0,
  kind: "INITIAL",
  status: "PENDING_EXTERNAL_ACTION",
  createdAt: "2026-01-01T00:00:00.000Z",
  zohoEnvelopeId: null,
  contractSignedAt: null,
  bgConsentAt: null,
  bgClearedAt: null,
  paidAt: null,
  membershipYear: null,
  attestations: [],
  requestedForHouseholdId: null,
  requestedForHousehold: null,
  subjectPerson: null,
  orgMembership: null,
  notRenewing: false,
  boardRecordedSignature: false,
  closedAsWrongPerson: false,
  blockedByCheckReview: false,
  holdsRejection: false,
};

const lead = (id: number) => ({ id, name: `Lead ${id}`, email: null, isHouseholdLead: true });
const adult = (id: number) => ({ id, name: `Adult ${id}`, email: null, isHouseholdLead: false });

const application = (id: number, householdId: number, extra: Partial<ProcessRow> = {}): ProcessRow => ({
  ...base,
  id,
  orgMembership: { householdId, status: "NONE", isVolunteerFamily: false, household: { name: `Family ${householdId}`, householdMembers: [lead(householdId * 10 + 1), lead(householdId * 10 + 2), adult(householdId * 10 + 3)] } },
  ...extra,
});

const named = (id: number, personId: number, extra: Partial<ProcessRow> = {}): ProcessRow => ({
  ...base,
  id,
  kind: "PERSON_BG",
  status: "PENDING_BG_REVIEW",
  bgConsentAt: "2026-01-02T00:00:00.000Z",
  subjectPerson: { id: personId, name: `Person ${personId}`, householdId: null },
  ...extra,
});

const unnamed = (id: number, householdId: number, extra: Partial<ProcessRow> = {}): ProcessRow => ({
  ...base,
  id,
  kind: "PERSON_BG",
  status: "PENDING_BG_REVIEW",
  bgConsentAt: "2026-01-02T00:00:00.000Z",
  requestedForHouseholdId: householdId,
  requestedForHousehold: { name: `Family ${householdId}`, householdMembers: [lead(householdId * 10 + 1)] },
  ...extra,
});

const ids = (rows: readonly ProcessRow[]) => rows.map((r) => r.id);

describe("signatureCancellable", () => {
  const signed = application(1, 1, { status: "PENDING_PAYMENT", contractSignedAt: "2026-01-02T00:00:00.000Z" });

  it("offers a signature the Board recorded by hand", () => {
    expect(signatureCancellable({ ...signed, boardRecordedSignature: true })).toBe(true);
  });

  it("does not offer an e-signature", () => {
    expect(signatureCancellable(signed)).toBe(false);
  });

  it("does not offer a hand-recorded signature once the household has paid", () => {
    expect(signatureCancellable({ ...signed, boardRecordedSignature: true, paidAt: "2026-01-03T00:00:00.000Z" })).toBe(false);
  });
});

type Status = NonNullable<ProcessRow["orgMembership"]>["status"];
const withStatus = (r: ProcessRow, status: Status): ProcessRow => ({ ...r, orgMembership: { ...r.orgMembership!, status } });
const inHousehold = (householdId: number, status: Status) => ({ id: 11, name: "Lead 11", householdId, household: { orgMembership: { status } } });

describe("cancelRefusal", () => {
  const signed = application(1, 1, { status: "PENDING_PAYMENT", contractSignedAt: "2026-01-02T00:00:00.000Z", boardRecordedSignature: true });

  it("lets the Board cancel, unless the household is denied", () => {
    expect(cancelRefusal(signed)).toBeNull();
    expect(cancelRefusal(withStatus(signed, "DENIED"))).toBe("This household has been denied membership, so its signature can't be cancelled.");
    expect(signatureCancellable(withStatus(signed, "DENIED"))).toBe(true);
  });
});

describe("resetRefusal", () => {
  const DENIED = "This household has been denied membership, so its background-check review cannot be reset.";

  it("lets the Board reset a blocked review, one in progress, and an application no check review blocked", () => {
    expect(resetRefusal(named(5, 11, { status: "BLOCKED" }))).toBeNull();
    expect(resetRefusal(named(5, 11))).toBeNull();
    expect(resetRefusal(application(1, 1, { status: "BLOCKED" }))).toBeNull();
  });

  it("points an application a check review blocked at that review", () => {
    expect(resetRefusal(application(1, 1, { status: "BLOCKED", blockedByCheckReview: true }))).toMatch(/Reset the person's check review instead/);
  });

  it("refuses for a denied household: the application's, or the one that asked for an unnamed review", () => {
    expect(resetRefusal(withStatus(application(1, 1, { status: "BLOCKED" }), "DENIED"))).toBe(DENIED);
    expect(resetRefusal(unnamed(5, 1, { requestedForHousehold: { name: null, householdMembers: [], orgMembership: { status: "DENIED" } } }))).toBe(DENIED);
  });

  it("judges a named review by its person's household, not the one that asked for it", () => {
    const asker = (status: Status) => ({ requestedForHouseholdId: 2, requestedForHousehold: { name: null, householdMembers: [], orgMembership: { status } } });
    expect(resetRefusal(named(5, 11, { subjectPerson: inHousehold(1, "DENIED"), ...asker("NONE") }))).toBe(DENIED);
    expect(resetRefusal(named(5, 11, { subjectPerson: inHousehold(1, "NONE"), ...asker("DENIED") }))).toBeNull();
  });
});

describe("wrongPersonCloseRefusal", () => {
  const DENIED = "This household has been denied membership, so its background-check review cannot be closed.";
  const asker = (status: Status) => ({ requestedForHouseholdId: 2, requestedForHousehold: { name: null, householdMembers: [], orgMembership: { status } } });

  it("judges a named review by its person's household, and an unnamed one by the household that asked", () => {
    expect(wrongPersonCloseRefusal(named(5, 11, { subjectPerson: inHousehold(1, "DENIED"), ...asker("NONE") }))).toBe(DENIED);
    expect(wrongPersonCloseRefusal(named(5, 11, { subjectPerson: inHousehold(1, "NONE"), ...asker("DENIED") }))).toBeNull();
    expect(wrongPersonCloseRefusal(unnamed(5, 2, asker("DENIED")))).toBe(DENIED);
  });
});

describe("a check review that still carries a rejection", () => {
  it("can be neither dismissed nor closed; one that carries none can be both", () => {
    const held = named(5, 11, { holdsRejection: true });
    expect(dismissable(held)).toBe(false);
    expect(heldRejectionRefusal(held)).toMatch(/still carries a rejection, so it cannot be closed/);
    expect(dismissable(named(5, 11))).toBe(true);
    expect(heldRejectionRefusal(named(5, 11))).toBeNull();
  });
});

describe("closable", () => {
  it("takes an unpaid open step, and not a paid, blocked or active one", () => {
    expect(closable(application(1, 1))).toBe(true);
    expect(closable(application(1, 1, { paidAt: "2026-01-03T00:00:00.000Z" }))).toBe(false);
    expect(closable(application(1, 1, { status: "BLOCKED" }))).toBe(false);
    expect(closable(application(1, 1, { status: "ACTIVE" }))).toBe(false);
  });
});

describe("reopenRefusal", () => {
  const today = new Date("2026-12-01T00:00:00.000Z");
  const boundary = new Date("2020-08-01T00:00:00.000Z");
  const refusal = (r: ProcessRow, open: ProcessRow[] = []) => reopenRefusal(r, open, boundary, today);
  const closed = application(1, 1, { status: "ARCHIVED", membershipYear: 2026 });

  it("lets a closed application reopen in its own year", () => {
    expect(refusal(closed)).toBeNull();
    expect(refusal({ ...closed, membershipYear: 2025 })).toMatch(/can't be reopened/);
  });

  it("refuses for a denied household, and a joining application of an active one", () => {
    expect(refusal(withStatus(closed, "DENIED"))).toMatch(/has been denied membership/);
    expect(refusal(withStatus(closed, "ACTIVE"))).toMatch(/already an active Treehouse Member/);
    expect(refusal(withStatus({ ...closed, kind: "RENEWAL" }, "ACTIVE"))).toBeNull();
  });

  it("refuses while the household has another open application, and names it", () => {
    expect(refusal(closed, [application(44, 1, { kind: "RENEWAL" })])).toMatch(/Another application \(#44\) is already open/);
    expect(refusal(closed, [application(44, 2), named(45, 11, { subjectPerson: inHousehold(1, "NONE") })])).toBeNull();
  });

  it("matches a per-person row by its person and kind, and an unnamed review by the household that asked", () => {
    const review = named(5, 11, { status: "ARCHIVED" });
    expect(refusal(review, [named(6, 11)])).toMatch(/#6/);
    expect(refusal(review, [named(6, 12), application(7, 1)])).toBeNull();
    const nobody = unnamed(5, 1, { status: "ARCHIVED" });
    expect(refusal(nobody, [unnamed(6, 1)])).toMatch(/#6/);
    expect(refusal(nobody, [unnamed(6, 2)])).toBeNull();
  });

  it("matches a re-sign only to an open re-sign of its own household", () => {
    const resign = application(5, 1, { kind: "MEMBERSHIP_RESIGN", status: "ARCHIVED" });
    expect(refusal(resign, [application(6, 1, { kind: "MEMBERSHIP_RESIGN" })])).toMatch(/Another application \(#6\) is already open/);
    expect(refusal(resign, [application(6, 2, { kind: "MEMBERSHIP_RESIGN" }), application(7, 1, { kind: "RENEWAL" })])).toBeNull();
    expect(refusal(closed, [application(6, 1, { kind: "MEMBERSHIP_RESIGN" })])).toBeNull();
  });

  it("refuses a wrong-person close only for a denied household; a later review is the server's to judge", () => {
    const wrongPerson = named(5, 11, { status: "ARCHIVED", closedAsWrongPerson: true });
    expect(refusal(wrongPerson, [named(6, 11)])).toBeNull();
    expect(refusal({ ...wrongPerson, subjectPerson: inHousehold(1, "DENIED") })).toBe("This household has been denied membership, so its background-check review cannot be reopened.");
  });
});

describe("reviewCountsToward", () => {
  const app = application(1, 1);

  it("counts a lead's started review", () => {
    expect(reviewCountsToward(named(5, 11), app)).toBe(true);
  });

  it("counts a blocked review", () => {
    expect(reviewCountsToward(named(5, 11, { status: "BLOCKED" }), app)).toBe(true);
  });

  it("does not count a lead's review with no check started", () => {
    expect(reviewCountsToward(named(5, 11, { bgConsentAt: null }), app)).toBe(false);
  });

  it("does not count another adult's review", () => {
    expect(reviewCountsToward(named(5, 13), app)).toBe(false);
  });

  it("counts an unnamed review requested for the household, and not for another", () => {
    expect(reviewCountsToward(unnamed(5, 1), app)).toBe(true);
    expect(reviewCountsToward(unnamed(5, 2), app)).toBe(false);
  });

  it("does not count a closed or cleared review", () => {
    expect(reviewCountsToward(named(5, 11, { status: "ARCHIVED" }), app)).toBe(false);
    expect(reviewCountsToward(named(5, 11, { status: "ACTIVE" }), app)).toBe(false);
  });

  it("does not count toward a per-person process", () => {
    expect(reviewCountsToward(named(5, 11), named(6, 11))).toBe(false);
  });
});

describe("reviewsFor and applicationsFor", () => {
  it("links a named review and its application both ways", () => {
    const app = application(1, 1);
    const review = named(5, 11);
    const rows = [app, review, application(2, 2)];
    expect(ids(reviewsFor(app, rows))).toEqual([5]);
    expect(ids(applicationsFor(review, rows))).toEqual([1]);
  });

  it("links an unnamed review and its application both ways", () => {
    const app = application(1, 1);
    const review = unnamed(5, 1);
    const rows = [app, review];
    expect(ids(reviewsFor(app, rows))).toEqual([5]);
    expect(ids(applicationsFor(review, rows))).toEqual([1]);
  });

  it("lists every review an application waits on", () => {
    const app = application(1, 1);
    const rows = [app, named(5, 11), named(6, 12), unnamed(7, 1), named(8, 13)];
    expect(ids(reviewsFor(app, rows))).toEqual([5, 6, 7]);
    expect(ids(applicationsFor(rows[1], rows))).toEqual([1]);
    expect(ids(applicationsFor(rows[4], rows))).toEqual([]);
  });

  it("lists every open application a review counts toward", () => {
    const review = named(5, 11);
    const rows = [application(1, 1), application(2, 1, { kind: "RENEWAL" }), review];
    expect(ids(applicationsFor(review, rows))).toEqual([1, 2]);
  });

  it("names no application that is cleared, active or closed", () => {
    const review = named(5, 11);
    const rows = [
      application(1, 1, { bgClearedAt: "2026-01-03T00:00:00.000Z" }),
      application(2, 1, { status: "ACTIVE" }),
      application(3, 1, { status: "ARCHIVED" }),
      review,
    ];
    expect(applicationsFor(review, rows)).toEqual([]);
  });

  it("finds no review, and no check started, for an application carrying only its own bgConsentAt", () => {
    const app = application(1, 1, { bgConsentAt: "2026-01-02T00:00:00.000Z" });
    expect(reviewsFor(app, [app])).toEqual([]);
    expect(householdCheckStarted(app, [app])).toBe(false);
  });
});

describe("householdCheckStarted", () => {
  it("agrees with reviewsFor", () => {
    const app = application(1, 1);
    expect(householdCheckStarted(app, [app, named(5, 13), unnamed(6, 2)])).toBe(false);
    expect(householdCheckStarted(app, [app, named(5, 11)])).toBe(true);
    expect(householdCheckStarted(app, [app, unnamed(6, 1)])).toBe(true);
  });

  it("is false for a per-person process", () => {
    expect(householdCheckStarted(named(5, 11), [named(5, 11)])).toBe(false);
  });
});

describe("processLabel", () => {
  it("names a review that names nobody for the household it was requested for", () => {
    expect(processLabel(unnamed(5, 3))).toBe("Family 3 — person not yet named");
  });

  it("names it for its household's leads when the household has no name", () => {
    expect(processLabel(unnamed(5, 3, { requestedForHousehold: { name: null, householdMembers: [lead(31), lead(32), adult(33)] } })))
      .toBe("Lead 31 & Lead 32 — person not yet named");
  });

  it("falls back to the household's number when its household is missing", () => {
    expect(processLabel(unnamed(5, 3, { requestedForHousehold: null }))).toBe("Household #3 — person not yet named");
  });

  it("names a named review for its person", () => {
    expect(processLabel(named(5, 31))).toBe("Person 31");
  });
});

describe("blockedCount", () => {
  const blockedReview = (householdId: number) => named(9, householdId * 10 + 1, { status: "BLOCKED", subjectPerson: { id: householdId * 10 + 1, name: "Rejected", householdId } });

  it("counts one rejection once: the review, not the household application it blocks", () => {
    expect(blockedCount([application(1, 3, { status: "BLOCKED" }), blockedReview(3)])).toBe(1);
  });

  it("counts a blocked application whose rejected person has left", () => {
    expect(blockedCount([application(1, 3, { status: "BLOCKED" }), blockedReview(4)])).toBe(2);
  });
});

describe("a paid application owed a refund", () => {
  it("shows in plain words, in red", () => {
    expect(statusLabel("PENDING_REFUND")).toBe("REFUND OWED");
    expect(statusColor("PENDING_REFUND")).toBe("red");
  });

  it("leaves the other labels as they are", () => {
    expect(statusLabel("ARCHIVED")).toBe("CLOSED");
    expect(statusLabel("not-renewing")).toBe("Not renewing");
    expect(statusLabel("PENDING_BG_CLEARANCE")).toBe("PENDING BG CLEARANCE");
  });
});

describe("reviewRejection", () => {
  const decisions = (...results: ("APPROVE" | "REJECT")[]) => results.map((result, id) => ({ id, result, subjectPersonId: 1, isMarkedVolunteerFamily: false }));

  it.each([
    ["one rejection", named(1, 1, { status: "BLOCKED", attestations: decisions("REJECT") }), "waiting"],
    ["one of each", named(1, 1, { status: "BLOCKED", attestations: decisions("REJECT", "APPROVE") }), "split"],
    ["two rejections", named(1, 1, { status: "BLOCKED", attestations: decisions("REJECT", "REJECT") }), "decided"],
    ["a waiting review", named(1, 1, { attestations: decisions("APPROVE") }), null],
    ["a blocked application", application(1, 1, { status: "BLOCKED" }), null],
  ])("%s", (_label, row, expected) => {
    expect(reviewRejection(row)).toBe(expected);
  });
});
