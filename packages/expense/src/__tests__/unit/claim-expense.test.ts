import { describe, expect, it } from "vitest";
import { attemptStamp, noEntryStep, outboxHoldReason, unapprovedReason } from "../../lib/rules/claimExpense";

type Hold = Parameters<typeof outboxHoldReason>[0];
const hold = (over: Partial<Hold> = {}): Hold => ({ reimburseeUnknown: false, taxWaits: false, lines: [], ...over });

const SEAT = "a line is missing a sign-off seat";
const BOARD = "the Board's approval of a purchase at or over the Board-review total is not recorded";

describe("outboxHoldReason", () => {
  it.each<[string, Hold, string | null]>([
    ["nothing", hold(), null],
    ["an unknown reimbursee before anything else", hold({ reimburseeUnknown: true, taxWaits: true, lines: ["TREASURER"] }), "the reimbursee is unknown"],
    ["waiting tax before a line's holds", hold({ taxWaits: true, lines: ["TREASURER", "BOARD_APPROVAL"] }), "the expense's tax waits on finance"],
    ["a missing seat", hold({ lines: ["SUBMITTER"] }), SEAT],
    ["seats missing on several lines, once", hold({ lines: ["SUBMITTER", "TREASURER", "TREASURER", "BOARD"] }), SEAT],
    ["a missing Board approval, once", hold({ lines: ["BOARD_APPROVAL", "BOARD_APPROVAL"] }), BOARD],
    ["a missing seat together with a missing Board approval", hold({ lines: ["BOARD_APPROVAL", "TREASURER"] }), `${SEAT}, and ${BOARD}`],
  ])("reports %s", (_, facts, reason) => {
    expect(outboxHoldReason(facts)).toBe(reason);
  });
});

describe("unapprovedReason", () => {
  it.each([
    [0, null],
    [1, "a line is not approved: it is pending, under exception, waiting for its new bucket's approver, or rejected"],
    [2, "a line is not approved: it is pending, under exception, waiting for its new bucket's approver, or rejected"],
  ])("with %i lines not approved", (count, reason) => {
    expect(unapprovedReason(count)).toBe(reason);
  });
});

describe("noEntryStep", () => {
  it.each<[string, Parameters<typeof noEntryStep>[0], ReturnType<typeof noEntryStep>]>([
    ["fails on a field that did not pass the gateway", { error: "not passed" }, { step: "fail", failure: { error: "not passed", failure: "bug" } }],
    ["sends unpostable data to finance", { unpostable: "the expense has no lines" }, { step: "settle", outcome: "unpostable", state: "NEEDS_FINANCE", note: "the expense has no lines" }],
    ["queues an expense finance must map", { queue: "no Vendor" }, { step: "settle", outcome: "queued", state: "AMBIGUOUS", note: "no Vendor" }],
    ["releases an expense with no Class, under a fixed note", { noClass: "Robotics" }, { step: "release", outcome: "no_class", note: "a line's bucket has no QuickBooks Class" }],
  ])("%s", (_, built, step) => {
    expect(noEntryStep(built)).toEqual(step);
  });
});

describe("attemptStamp", () => {
  const NOW = new Date(5_000);
  const EARLIER = new Date(1_000);
  const mayCreate = { mayCreate: true, closedThrough: "2099-01-01" };
  const matchOnly = { ...mayCreate, mayCreate: false };

  it.each<[string, Parameters<typeof attemptStamp>[0], Date | null]>([
    ["stamps a first attempt dated after the closed date", { attemptedAt: null, gate: mayCreate, date: "2099-01-02", now: NOW }, NOW],
    ["leaves one dated on the closed date unstamped", { attemptedAt: null, gate: mayCreate, date: "2099-01-01", now: NOW }, null],
    ["leaves one dated before the closed date unstamped", { attemptedAt: null, gate: mayCreate, date: "2098-12-31", now: NOW }, null],
    ["leaves one that may only match unstamped", { attemptedAt: null, gate: matchOnly, date: "2099-01-02", now: NOW }, null],
    ["keeps an earlier stamp when the post may create", { attemptedAt: EARLIER, gate: mayCreate, date: "2099-01-02", now: NOW }, EARLIER],
    ["keeps an earlier stamp when the post may only match", { attemptedAt: EARLIER, gate: matchOnly, date: "2099-01-02", now: NOW }, EARLIER],
  ])("%s", (_, facts, stamp) => {
    expect(attemptStamp(facts)).toEqual(stamp);
  });
});
