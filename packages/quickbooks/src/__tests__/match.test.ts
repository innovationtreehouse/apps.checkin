import { describe, expect, it } from "vitest";
import { billCandidate, depositCandidate, findMatch, ownEntryOf, purchaseCandidate, shiftDate, strayEntries, type MatchRequest } from "../match";
import { appKeyOf, appKeysOf, qbKey } from "../client";
import type { QboBill, QboDeposit, QboPurchase } from "../types";

// Recorded-shape QBO fixtures (trimmed to the fields matching reads).
const deposit = (Id: string, TxnDate: string, TotalAmt: number, extra: Partial<QboDeposit> = {}): QboDeposit => ({
  Id,
  TxnDate,
  TotalAmt,
  DepositToAccountRef: { value: "35", name: "Checking" },
  ...extra,
});

const keyInNote = (d: QboDeposit) => /^app:(\S+)$/.exec(d.PrivateNote ?? "")?.[1];

const base: MatchRequest = {
  date: "2025-03-03",
  amountCents: 123_45,
  ref: "35",
  key: qbKey("income", "gid://shopify/Payout/1"),
  window: { from: "2025-03-03", to: "2025-03-10" },
  claimedIds: new Set(),
  excludedIds: new Set(),
};

const run = (deposits: QboDeposit[], req: Partial<MatchRequest> = {}) =>
  findMatch(
    deposits.map((d) => depositCandidate(d, keyInNote)),
    { ...base, ...req },
  );

const found = (d: QboDeposit, via: "key" | "amount") => ({ kind: "found", entry: depositCandidate(d, keyInNote), via });

describe("findMatch", () => {
  it("ignores a voided entry carrying the key, so nothing stops a create", () => {
    expect(run([deposit("10", "2025-03-05", 0, { PrivateNote: `app:${base.key}` })])).toEqual({ kind: "not-found" });
  });

  it("still finds a hand entry beside a voided entry carrying the key", () => {
    const hand = deposit("11", "2025-03-05", 123.45);
    expect(run([deposit("10", "2025-03-05", 0, { PrivateNote: `app:${base.key}` }), hand])).toEqual(found(hand, "amount"));
  });

  it("finds a $0 record's own $0 entry by key", () => {
    const own = deposit("10", "2025-03-05", 0, { PrivateNote: `app:${base.key}` });
    expect(run([own], { amountCents: 0 })).toEqual(found(own, "key"));
  });

  it("finds a single hand entry on net amount + date in window", () => {
    const hand = deposit("10", "2025-03-05", 123.45);
    expect(run([hand, deposit("11", "2025-03-05", 99)])).toEqual(found(hand, "amount"));
  });

  it("ignores entries outside the window, on another account, or for another amount", () => {
    const misses = [
      deposit("1", "2025-03-02", 123.45),
      deposit("2", "2025-03-11", 123.45),
      deposit("3", "2025-03-05", 123.45, { DepositToAccountRef: { value: "36" } }),
      deposit("4", "2025-03-05", 123.44),
    ];
    expect(run(misses)).toEqual({ kind: "not-found" });
  });

  it("sends more than one candidate to a person", () => {
    expect(run([deposit("10", "2025-03-04", 123.45), deposit("12", "2025-03-09", 123.45)])).toEqual({
      kind: "ambiguous",
      ids: ["10", "12"],
    });
  });

  it("skips excluded and already-claimed entries", () => {
    const rows = [deposit("10", "2025-03-04", 123.45), deposit("12", "2025-03-09", 123.45)];
    expect(run(rows, { excludedIds: new Set(["10"]) })).toEqual(found(rows[1], "amount"));
    expect(run(rows, { claimedIds: new Set(["12"]) })).toEqual(found(rows[0], "amount"));
    expect(run(rows, { excludedIds: new Set(["10"]), claimedIds: new Set(["12"]) })).toEqual({ kind: "not-found" });
  });

  it("finds the app's own creation by the caller's key, ahead of a hand entry of the same amount", () => {
    const own = deposit("20", "2025-03-04", 123.45, { PrivateNote: `app:${base.key}` });
    const hand = deposit("21", "2025-03-04", 123.45);
    expect(run([own, hand])).toEqual(found(own, "key"));
  });

  it("finds a key hit dated a day or two off, as long as it is inside the window", () => {
    const own = deposit("20", "2025-03-01", 123.45, { PrivateNote: `app:${base.key}` });
    expect(run([own], { date: "2025-03-03", window: { from: "2025-03-01", to: "2025-03-10" } })).toEqual(found(own, "key"));
  });

  it.each([
    ["for another amount", deposit("20", "2025-03-04", 1, { PrivateNote: `app:${base.key}` })],
    ["on another account", deposit("20", "2025-03-04", 123.45, { PrivateNote: `app:${base.key}`, DepositToAccountRef: { value: "36" } })],
    ["dated before the window", deposit("20", "2025-03-02", 123.45, { PrivateNote: `app:${base.key}` })],
    ["dated after the window", deposit("20", "2025-03-11", 123.45, { PrivateNote: `app:${base.key}` })],
  ])("sends a key hit %s to a person, never found and never not-found", (_, own) => {
    const hand = deposit("21", "2025-03-04", 123.45);
    expect(run([own])).toEqual({ kind: "ambiguous", ids: ["20"] });
    expect(run([own, hand])).toEqual({ kind: "ambiguous", ids: ["20"] });
  });

  it("sends a matching entry carrying another record's key to a person (a copied memo)", () => {
    const other = deposit("22", "2025-03-04", 123.45, { PrivateNote: "app:gid://shopify/Payout/2" });
    const hand = deposit("21", "2025-03-05", 123.45);
    expect(run([other])).toEqual({ kind: "ambiguous", ids: ["22"] });
    expect(run([hand, other])).toEqual({ kind: "ambiguous", ids: ["21", "22"] });
  });

  it("sends an entry carrying two different keys to a person, matching or not", () => {
    const both = (TotalAmt: number) =>
      depositCandidate(deposit("24", "2025-03-04", TotalAmt, { PrivateNote: "[checkin:income:1]\n[checkin:income:2]" }), appKeyOf);
    const req = { ...base, key: qbKey("income", "1") };
    expect(findMatch([both(123.45)], req)).toEqual({ kind: "ambiguous", ids: ["24"] });
    expect(findMatch([both(1)], req)).toEqual({ kind: "ambiguous", ids: ["24"] });
    expect(findMatch([both(123.45)], { ...base, key: qbKey("income", "3") })).toEqual({ kind: "ambiguous", ids: ["24"] });
  });

  it("finds the app's entry by key after a bookkeeper adds a line below the marker", () => {
    const edited = depositCandidate(deposit("25", "2025-03-04", 123.45, { PrivateNote: "[checkin:income:1]\nchecked by finance" }), appKeyOf);
    expect(findMatch([edited], { ...base, key: qbKey("income", "1") })).toEqual({ kind: "found", entry: edited, via: "key" });
  });

  it("ignores another record's key entry that does not match, or that its record already holds", () => {
    const off = deposit("22", "2025-03-04", 99, { PrivateNote: "app:gid://shopify/Payout/2" });
    const held = deposit("23", "2025-03-04", 123.45, { PrivateNote: "app:gid://shopify/Payout/2" });
    expect(run([off])).toEqual({ kind: "not-found" });
    expect(run([held], { claimedIds: new Set(["23"]) })).toEqual({ kind: "not-found" });
  });

  it("sends a key hit that is excluded, claimed or duplicated to a person", () => {
    const own = deposit("20", "2025-03-04", 123.45, { PrivateNote: `app:${base.key}` });
    const twin = deposit("23", "2025-03-04", 123.45, { PrivateNote: `app:${base.key}` });
    expect(run([own], { excludedIds: new Set(["20"]) })).toEqual({ kind: "ambiguous", ids: ["20"] });
    expect(run([own], { claimedIds: new Set(["20"]) })).toEqual({ kind: "ambiguous", ids: ["20"] });
    expect(run([own, twin])).toEqual({ kind: "ambiguous", ids: ["20", "23"] });
  });

  it("skips the ref check when the request carries none", () => {
    const elsewhere = deposit("3", "2025-03-05", 123.45, { DepositToAccountRef: { value: "36" } });
    expect(run([elsewhere], { ref: undefined })).toEqual(found(elsewhere, "amount"));
  });

  it("rejects bad dates and a reversed window", () => {
    expect(() => run([], { date: "2025-3-3" })).toThrow(/Invalid QBO date/);
    expect(() => run([], { window: { from: "2025-03-10", to: "2025-03-03" } })).toThrow(/reversed/);
  });
});

describe("candidate adapters", () => {
  it("converts QBO decimal amounts to cents", () => {
    expect(depositCandidate(deposit("1", "2025-03-03", 1.005))).toEqual({
      id: "1",
      date: "2025-03-03",
      amountCents: 101,
      ref: "35",
      appKey: undefined,
    });
  });
  it("matches a Purchase on its payment account and a Bill on its vendor", () => {
    const purchase: QboPurchase = { Id: "5", TxnDate: "2025-03-03", TotalAmt: 12, AccountRef: { value: "41" } };
    const bill: QboBill = { Id: "6", TxnDate: "2025-03-03", TotalAmt: 12, VendorRef: { value: "77" }, Balance: 0 };
    expect(purchaseCandidate(purchase)).toMatchObject({ amountCents: 1200, ref: "41" });
    expect(billCandidate(bill, (b) => b.DocNumber)).toMatchObject({ ref: "77", appKey: undefined });
    expect(billCandidate({ ...bill, DocNumber: "exp-9" }, (b) => b.DocNumber)).toMatchObject({ appKey: "exp-9" });
  });
});

describe("shiftDate", () => {
  it("crosses month, year and leap-day boundaries", () => {
    expect(shiftDate("2026-01-31", 1)).toBe("2026-02-01");
    expect(shiftDate("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDate("2024-03-01", -1)).toBe("2024-02-29");
    expect(shiftDate("2026-03-01", -7)).toBe("2026-02-22");
  });

  it("throws on a date that does not parse", () => {
    expect(() => shiftDate("not-a-date", 1)).toThrow(RangeError);
  });
});

describe("ownEntryOf", () => {
  const KEY = qbKey("income", "1");
  const keyed = (Id: string, TotalAmt = 10, note = `[checkin:${KEY}]`) => deposit(Id, "2025-03-04", TotalAmt, { PrivateNote: note });
  const read = (entries: QboDeposit[], full = false) => ({ entries, full });

  it("splits a memo's keys", () => {
    expect(appKeysOf({ PrivateNote: "[checkin:a]\n[checkin:b]" })).toEqual(["a", "b"]);
    expect(appKeysOf({})).toEqual([]);
  });

  it("finds none when no entry carries the key", () => {
    expect(ownEntryOf(read([deposit("1", "2025-03-04", 10), keyed("2", 10, "[checkin:income:2]")]), KEY, false)).toEqual({ kind: "none" });
  });

  it("finds the one entry carrying the key", () => {
    const own = keyed("3");
    expect(ownEntryOf(read([deposit("1", "2025-03-04", 10), own]), KEY, false)).toEqual({ kind: "one", entry: own });
  });

  it("is unsure on a full page, even with a match", () => {
    expect(ownEntryOf(read([keyed("3")], true), KEY, false)).toEqual({ kind: "unsure", reason: "fullPage" });
  });

  it("is unsure when several entries carry the key", () => {
    const [a, b] = [keyed("4"), keyed("5")];
    expect(ownEntryOf(read([a, b]), KEY, false)).toEqual({ kind: "unsure", reason: "severalKeyed", entries: [a, b] });
  });

  it("never takes an entry carrying another key beside it, alone or beside a clean one", () => {
    const shared = keyed("6", 10, `[checkin:${KEY}] [checkin:income:9]`);
    expect(ownEntryOf(read([shared]), KEY, false)).toEqual({ kind: "unsure", reason: "manyKeys", entry: shared });
    expect(ownEntryOf(read([keyed("7"), shared]), KEY, false)).toEqual({ kind: "unsure", reason: "manyKeys", entry: shared });
  });

  it("counts a $0 entry only when $0 may be the record's own", () => {
    const voided = keyed("8", 0);
    expect(ownEntryOf(read([voided]), KEY, false)).toEqual({ kind: "none" });
    expect(ownEntryOf(read([voided]), KEY, true)).toEqual({ kind: "one", entry: voided });
    const live = keyed("9");
    expect(ownEntryOf(read([voided, live]), KEY, false)).toEqual({ kind: "one", entry: live });
  });
});

describe("strayEntries", () => {
  const KEYS: ReadonlyMap<string, number> = new Map([["expense:1", 1], ["expense:2", 2]]);
  const noted = (Id: string, PrivateNote?: string, TotalAmt = 10) => ({ Id, TotalAmt, PrivateNote });
  const strays = (...entries: ReturnType<typeof noted>[]) => strayEntries(entries, KEYS, "expense").map(({ entry, id }) => [entry.Id, id]);

  it.each([
    ["a $0 entry", noted("10", "[checkin:expense:1]", 0)],
    ["an entry with no note", noted("10")],
    ["an entry whose note has no key", noted("10", "booked by hand")],
    ["another lane's key", noted("10", "[checkin:income:1]")],
    ["the key of a lane whose name starts with this one's", noted("10", "[checkin:expense2:1]")],
  ])("skips %s", (_, entry) => {
    expect(strays(entry)).toEqual([]);
  });

  it("gives the entry itself with the id of the record that has its key", () => {
    const entry = noted("10", "[checkin:expense:1]");
    const [item] = strayEntries([entry], KEYS, "expense");
    expect(item.entry).toBe(entry);
    expect(item.id).toBe(1);
  });

  it("gives an undefined id for a key no record has", () => {
    expect(strays(noted("10", "[checkin:expense:9]"))).toEqual([["10", undefined]]);
  });

  it("gives one item per key of the lane", () => {
    expect(strays(noted("10", "[checkin:expense:2]\n[checkin:income:1]\n[checkin:expense:1]"))).toEqual([["10", 2], ["10", 1]]);
  });

  it("keeps the entries in reading order, then their keys", () => {
    expect(strays(noted("12", "[checkin:expense:2]"), noted("10", "[checkin:expense:9]\n[checkin:expense:1]"), noted("11", "[checkin:expense:2]"))).toEqual([
      ["12", 2],
      ["10", undefined],
      ["10", 1],
      ["11", 2],
    ]);
  });
});
